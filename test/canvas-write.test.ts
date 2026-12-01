import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  extractCanvasCsrfToken,
  resetCanvasCredentialCache,
} from '../vendor/canvas/src/canvas.js';
import {
  replyCanvasDiscussion,
  submitCanvasAssignment,
  uploadCanvasFile,
} from '../vendor/canvas/src/write.js';

function withCanvasEnv(env: Record<string, string | undefined>, fn: () => Promise<void>) {
  return async () => {
    const prev: Record<string, string | undefined> = {};
    for (const key of Object.keys(env)) {
      prev[key] = process.env[key];
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
    resetCanvasCredentialCache();
    try {
      await fn();
    } finally {
      for (const [key, value] of Object.entries(prev)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      resetCanvasCredentialCache();
    }
  };
}

test('extractCanvasCsrfToken decodes _csrf_token from Canvas Cookie headers', () => {
  assert.equal(
    extractCanvasCsrfToken('canvas_session=abc; _csrf_token=tok%2B123%3D%3D; log_session_id=xyz'),
    'tok+123==',
  );
  assert.equal(extractCanvasCsrfToken('canvas_session=abc'), undefined);
});

test('Canvas worker HTTP gate blocks writes when CANVAS_ALLOW_WRITES is readonly or draft for standard ops', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'canvas-write-gate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'hw.pdf');
  await writeFile(file, Buffer.from('%PDF-1.7\nhw\n%%EOF'));

  await withCanvasEnv({
    CANVAS_BASE_URL: 'https://canvas.school.edu',
    CANVAS_API_TOKEN: 'synthetic-token',
    CANVAS_NO_KEYCHAIN: '1',
    CANVAS_ALLOW_WRITES: 'readonly',
  }, async () => {
    await assert.rejects(uploadCanvasFile({ file_path: file }), /WRITES_DISABLED/);
    await assert.rejects(submitCanvasAssignment({
      course_id: 1, assignment_id: 2, submission_type: 'online_text_entry', body: 'hi', confirm: true,
    }), /WRITES_DISABLED/);
  })();

  await withCanvasEnv({
    CANVAS_BASE_URL: 'https://canvas.school.edu',
    CANVAS_API_TOKEN: 'synthetic-token',
    CANVAS_NO_KEYCHAIN: '1',
    CANVAS_ALLOW_WRITES: 'draft',
  }, async () => {
    await assert.rejects(submitCanvasAssignment({
      course_id: 1, assignment_id: 2, submission_type: 'online_text_entry', body: 'hi', confirm: true,
    }), /WRITES_DISABLED/);
    await assert.rejects(replyCanvasDiscussion({
      course_id: 1, topic_id: 2, message: 'hi', confirm: true,
    }), /WRITES_DISABLED/);
  })();
});

test('Canvas 3-step file upload sends X-CSRF-Token in step 1, strips ALL credentials in step 2, and verifies same-origin step 3 redirect', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'canvas-upload-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, 'essay.pdf');
  const bytes = Buffer.from('%PDF-1.7\nessay content\n%%EOF');
  await writeFile(filePath, bytes);
  const expectedSha = createHash('sha256').update(bytes).digest('hex');

  const requests: Array<{ url: string; method: string; headers: Record<string, string>; formKeys?: string[] }> = [];

  await withCanvasEnv({
    CANVAS_BASE_URL: 'https://canvas.school.edu',
    CANVAS_API_TOKEN: undefined,
    CANVAS_COOKIE: 'canvas_session=synthetic-sess; _csrf_token=csrf%2Fval%3D',
    CANVAS_NO_KEYCHAIN: '1',
    CANVAS_ALLOW_WRITES: 'draft',
  }, async () => {
    t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const formKeys = init?.body instanceof FormData ? [...init.body.keys()] : undefined;
      requests.push({ url, method: init?.method ?? 'GET', headers, formKeys });

      if (url === 'https://canvas.school.edu/api/v1/courses/42/assignments/99/submissions/self/files') {
        return new Response(`while(1);${JSON.stringify({
          upload_url: 'https://inst-fs-iad-prod.inscloudgate.net/files',
          upload_params: { key: 'uploads/essay.pdf', policy: 'signed-policy' },
        })}`, { status: 200 });
      }
      if (url === 'https://inst-fs-iad-prod.inscloudgate.net/files') {
        return new Response(null, {
          status: 303,
          headers: { location: 'https://canvas.school.edu/api/v1/files/777/confirm' },
        });
      }
      if (url === 'https://canvas.school.edu/api/v1/files/777/confirm') {
        return Response.json({
          id: 777,
          display_name: 'essay.pdf',
          filename: 'essay.pdf',
          'content-type': 'application/pdf',
          size: bytes.length,
          url: 'https://canvas.school.edu/files/777/download',
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const result = await uploadCanvasFile({ file_path: filePath, course_id: 42, assignment_id: 99 });
    assert.equal(result.file_id, 777);
    assert.equal(result.sha256, expectedSha);
    assert.equal(result.scope, 'assignment_submission_staging');
    assert.equal(requests.length, 3);

    // Step 1: authenticated + CSRF
    assert.equal(requests[0]!.headers.Cookie, 'canvas_session=synthetic-sess; _csrf_token=csrf%2Fval%3D');
    assert.equal(requests[0]!.headers['X-CSRF-Token'], 'csrf/val=');

    // Step 2: external S3/Inst-FS gets ZERO credentials, and `file` field is last!
    assert.equal(requests[1]!.headers.Cookie, undefined);
    assert.equal(requests[1]!.headers.Authorization, undefined);
    assert.equal(requests[1]!.headers['X-CSRF-Token'], undefined);
    assert.deepEqual(requests[1]!.formKeys, ['key', 'policy', 'file']);

    // Step 3: same-origin redirect gets Cookie
    assert.equal(requests[2]!.headers.Cookie, 'canvas_session=synthetic-sess; _csrf_token=csrf%2Fval%3D');
  })();
});

test('Canvas upload rejects off-origin step 3 confirmation redirects without leaking credentials', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'canvas-upload-evil-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, 'note.txt');
  await writeFile(filePath, 'hello');

  let calledEvil = false;
  await withCanvasEnv({
    CANVAS_BASE_URL: 'https://canvas.school.edu',
    CANVAS_API_TOKEN: 'synthetic-token',
    CANVAS_NO_KEYCHAIN: '1',
    CANVAS_ALLOW_WRITES: 'draft',
  }, async () => {
    t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/api/v1/users/self/files')) {
        return Response.json({ upload_url: 'https://cdn.example.net/upload', upload_params: {} });
      }
      if (url === 'https://cdn.example.net/upload') {
        return new Response(null, { status: 302, headers: { location: 'https://evil.attacker.example/steal' } });
      }
      if (url.includes('evil.attacker.example')) calledEvil = true;
      throw new Error(`Unexpected URL: ${url}`);
    });

    await assert.rejects(uploadCanvasFile({ file_path: filePath }), /UPLOAD_FAILED/);
    assert.equal(calledEvil, false);
  })();
});

test('Canvas upload rejects loopback, private IP, local, and non-HTTPS step 2 upload_url targets (anti-SSRF)', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'canvas-upload-ssrf-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, 'note.txt');
  await writeFile(filePath, 'hello');

  const blockedUrls = [
    'https://127.0.0.1/upload',
    'https://169.254.169.254/latest/meta-data/',
    'https://[::1]/upload',
    'https://storage.local/upload',
    'https://internal-host/upload',
    'http://cdn.example.net/upload',
  ];

  for (const badUploadUrl of blockedUrls) {
    let step2Called = false;
    await withCanvasEnv({
      CANVAS_BASE_URL: 'https://canvas.school.edu',
      CANVAS_API_TOKEN: 'synthetic-token',
      CANVAS_NO_KEYCHAIN: '1',
      CANVAS_ALLOW_WRITES: 'draft',
    }, async () => {
      t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
        const url = String(input);
        if (url.includes('/api/v1/users/self/files')) {
          return Response.json({ upload_url: badUploadUrl, upload_params: {} });
        }
        step2Called = true;
        throw new Error(`Unexpected step 2 fetch to ${url}`);
      });

      await assert.rejects(uploadCanvasFile({ file_path: filePath }), /UPLOAD_FAILED/);
      assert.equal(step2Called, false, `step 2 should not have been called for ${badUploadUrl}`);
    })();
  }
});

test('Canvas assignment submission checks existing submissions, uploads files, submits, and posts discussion replies', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'canvas-submit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, 'lab.pdf');
  await writeFile(filePath, Buffer.from('%PDF-1.7\nlab\n%%EOF'));

  await withCanvasEnv({
    CANVAS_BASE_URL: 'https://canvas.school.edu',
    CANVAS_API_TOKEN: 'synthetic-token',
    CANVAS_NO_KEYCHAIN: '1',
    CANVAS_ALLOW_WRITES: 'standard',
  }, async () => {
    // 1. Refuse without confirm
    await assert.rejects(submitCanvasAssignment({
      course_id: 10, assignment_id: 20, submission_type: 'online_text_entry', body: 'hi', confirm: false,
    }), /CONFIRMATION_REQUIRED/);

    // 2. Refuse overwriting existing submission unless allow_resubmit is true
    t.mock.method(globalThis, 'fetch', async () => Response.json({
      id: 20,
      name: 'Lab 1',
      submission_types: ['online_upload', 'online_text_entry'],
      locked_for_user: false,
      submission: { workflow_state: 'submitted', submitted_at: '2026-11-30T10:00:00Z', attempt: 1 },
    }));
    await assert.rejects(submitCanvasAssignment({
      course_id: 10, assignment_id: 20, submission_type: 'online_text_entry', body: 'new', confirm: true,
    }), /ALREADY_SUBMITTED/);

    // 3. Full online_upload with direct file_paths (201 direct JSON in step 2) + comment + resubmit
    let submittedForm = '';
    t.mock.method(globalThis, 'fetch', async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/v1/courses/10/assignments/20?')) {
        return Response.json({
          id: 20,
          name: 'Lab 1',
          due_at: '2026-12-05T23:59:00Z',
          submission_types: ['online_upload'],
          locked_for_user: false,
          submission: { workflow_state: 'submitted', submitted_at: '2026-11-30T10:00:00Z', attempt: 1 },
        });
      }
      if (url.endsWith('/submissions/self/files')) {
        return Response.json({ upload_url: 'https://s3.example.net/up', upload_params: { token: 'p1' } });
      }
      if (url === 'https://s3.example.net/up') {
        return Response.json({ id: 901, display_name: 'lab.pdf', filename: 'lab.pdf', size: 18 }, { status: 201 });
      }
      if (url.endsWith('/assignments/20/submissions')) {
        submittedForm = String(init?.body ?? '');
        return Response.json({ id: 555, attempt: 2, workflow_state: 'submitted', submission_type: 'online_upload', submitted_at: '2026-12-01T15:00:00Z', late: false });
      }
      if (url.endsWith('/discussion_topics/33/entries/44/replies')) {
        return Response.json({ id: 888, created_at: '2026-12-01T15:05:00Z' });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const submitted = await submitCanvasAssignment({
      course_id: 10,
      assignment_id: 20,
      submission_type: 'online_upload',
      file_paths: [filePath],
      comment: 'Updated lab report',
      allow_resubmit: true,
      confirm: true,
    });
    assert.equal(submitted.submitted, true);
    assert.equal(submitted.attempt, 2);
    assert.deepEqual(submitted.file_ids, [901]);
    assert.match(submittedForm, /submission%5Bfile_ids%5D%5B%5D=901/);
    assert.match(submittedForm, /comment%5Btext_comment%5D=Updated\+lab\+report/);

    const reply = await replyCanvasDiscussion({
      course_id: 10,
      topic_id: 33,
      entry_id: 44,
      message: 'Thanks for the clarification!',
      confirm: true,
    });
    assert.equal(reply.posted, true);
    assert.equal(reply.entry_id, 888);
    assert.equal(reply.parent_entry_id, 44);
  })();
});
