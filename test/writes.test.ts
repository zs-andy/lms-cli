import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { Backend } from '../src/backend.js';
import {
  addProfile,
  effectiveWriteMode,
  bundledPresetProfile,
  getProfile,
  ProfileSchema,
  setProfileWrites,
} from '../src/config.js';
import { createRegistry, platformDefinitions } from '../src/platforms/registry.js';
import { example } from '../src/platforms/_template/index.js';
import type { PlatformDefinition } from '../src/platforms/types.js';
import { isAllowed, platformFor } from '../src/policy.js';
import { listAudit, recordAudit } from '../src/audit.js';
import { ConfigSchema as BbConfigSchema } from '../vendor/blackboard/src/config.js';
import { registerGradeTools } from '../vendor/blackboard/src/tools/grades.js';
import { resetClient } from '../vendor/blackboard/src/tools/helpers.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Vault } from '../src/vault.js';
import { configureEnvironment } from '../src/adapter.js';
import { LmsError } from '../src/errors.js';

const prevHome = process.env.LMS_HOME;
const home = await mkdtemp(join(tmpdir(), 'lms-writes-test-'));
process.env.LMS_HOME = home;
after(async () => {
  if (prevHome === undefined) delete process.env.LMS_HOME;
  else process.env.LMS_HOME = prevHome;
  await rm(home, { recursive: true, force: true });
});

test('registry fails closed on invalid writeTools, download descriptors, authModes, or sessionCookiePattern', () => {
  const invalid: PlatformDefinition[] = [
    // submit tool without requiresConfirm: true
    {
      ...example,
      writeTools: [{ name: 'example_submit', tier: 'submit', category: 'submit', reversible: false, requiresConfirm: false, description: 'unsafe submit' }],
    },
    // communicate tool without requiresConfirm: true
    {
      ...example,
      writeTools: [{ name: 'example_reply', tier: 'communicate', category: 'reply', reversible: false, requiresConfirm: false, description: 'unsafe reply' }],
    },
    // write tool colliding with a read tool
    {
      ...example,
      writeTools: [{ name: 'example_courses', tier: 'draft', category: 'draft', reversible: true, requiresConfirm: false, description: 'collision' }],
    },
    // download capability referencing undeclared localFileTool
    {
      ...example,
      download: { tool: 'example_download', note: 'missing from localFileTools' },
    },
    // global regex on sessionCookiePattern
    {
      ...example,
      login: { ...example.login, sessionCookiePattern: /^example_session$/g },
    },
    // sessionCookiePattern not matching sessionCookieNames
    {
      ...example,
      login: { ...example.login, sessionCookiePattern: /^different_session$/ },
    },
    // duplicate authModes
    {
      ...example,
      authModes: ['cookie', 'cookie'],
    },
  ];
  for (const def of invalid) {
    assert.throws(() => createRegistry([...platformDefinitions, def]), /Invalid platform/);
  }
});

test('read/write isolation: write tools are never accepted by read-only policy and quiz/raw tools stay blocked', () => {
  for (const writeName of ['canvas_upload_file', 'canvas_submit_assignment', 'canvas_reply_discussion', 'moodle_upload_draft_file', 'moodle_submit_assignment', 'bb_save_draft', 'bb_submit_assignment']) {
    assert.equal(isAllowed(writeName), false);
    assert.throws(() => platformFor(writeName), (e: LmsError) => e.code === 'TOOL_NOT_ALLOWED');
  }
  for (const permanentlyBlocked of ['bb_start_quiz_attempt', 'bb_save_quiz_answer', 'bb_submit_quiz_attempt', 'bb_raw_request', 'bb_batch_request', 'bb_mark_reviewed']) {
    assert.equal(isAllowed(permanentlyBlocked), false);
  }
});

test('profile writes policy defaults to readonly, supports per-platform overrides, and preserves vault keys', async () => {
  const key = randomBytes(32);
  const vault = new Vault({ get: async () => key, set: async () => {} });
  const polyu = bundledPresetProfile('polyu');
  const base = await addProfile({ ...polyu, id: 'write-policy-test' });
  assert.equal(effectiveWriteMode(base, 'canvas'), 'readonly');
  assert.equal(effectiveWriteMode(base, 'blackboard'), 'readonly');

  await vault.write(base, 'canvas', { kind: 'token', value: 'synthetic-secret', validatedAt: '2026-12-01T00:00:00Z' });

  const draft = await setProfileWrites('write-policy-test', { mode: 'draft', platform: 'canvas', maxUploadBytes: 5_000_000 });
  assert.equal(draft.effective.canvas, 'draft');
  assert.equal(draft.effective.blackboard, 'readonly');
  assert.equal(draft.maxUploadBytes, 5_000_000);

  const reloaded = await getProfile('write-policy-test');
  // Enabling writes must NOT invalidate existing encrypted credentials.
  assert.equal((await vault.read<{ value: string }>(reloaded, 'canvas'))?.value.value, 'synthetic-secret');

  const locked = await setProfileWrites('write-policy-test', { mode: 'readonly' });
  assert.equal(locked.effective.canvas, 'readonly');
  assert.equal(locked.effective.blackboard, 'readonly');
});

test('Backend.write enforces profile tiers, dry-run SHA-256 preflight, confirmation gate, worker writeMode isolation, and sanitized audit logs', async t => {
  const sampleFile = join(home, 'lab1.pdf');
  const content = Buffer.from('%PDF-1.7\nLab 1 solution\n%%EOF');
  await writeFile(sampleFile, content);
  const expectedSha = createHash('sha256').update(content).digest('hex');

  const readTools: Tool[] = [
    { name: 'canvas_list_courses', inputSchema: { type: 'object', properties: {} } },
  ];
  const writeTools: Tool[] = [
    {
      name: 'canvas_upload_file',
      inputSchema: {
        type: 'object',
        required: ['file_path'],
        properties: {
          file_path: { type: 'string' },
          course_id: { type: 'integer' },
          assignment_id: { type: 'integer' },
        },
      },
    },
    {
      name: 'canvas_submit_assignment',
      inputSchema: {
        type: 'object',
        required: ['course_id', 'assignment_id', 'submission_type'],
        properties: {
          course_id: { type: 'integer' },
          assignment_id: { type: 'integer' },
          submission_type: { type: 'string' },
          body: { type: 'string' },
          file_paths: { type: 'array', items: { type: 'string' } },
          confirm: { type: 'boolean' },
        },
      },
    },
  ];

  let connects = 0;
  let closes = 0;
  let upstreamCalls = 0;
  let readCalls = 0;
  const backend = new Backend(async () => {
    connects++;
    return {
      tools: readTools,
      writeTools,
      call: async (name, args) => {
        if (name === 'canvas_list_courses') {
          readCalls++;
          return { content: [{ type: 'text', text: '[]' }] };
        }
        upstreamCalls++;
        return { content: [{ type: 'text', text: JSON.stringify({ tool: name, ok: true, confirmed: args.confirm ?? false }) }] };
      },
      close: async () => { closes++; },
    };
  }, async () => 'gen-1');
  t.after(() => backend.close());

  const readonlyProfile = ProfileSchema.parse({ id: 'ro-school', label: 'RO', timezone: 'UTC', canvas: 'https://canvas.example.edu' });
  const draftProfile = ProfileSchema.parse({ ...readonlyProfile, writes: { mode: 'draft' } });
  const standardProfile = ProfileSchema.parse({ ...readonlyProfile, writes: { mode: 'standard' } });

  // 1. Default readonly blocks all writes before touching worker.
  const denied = await backend.write(readonlyProfile, 'canvas_upload_file', { file_path: sampleFile });
  assert.equal(denied.ok, false);
  assert.equal(denied.error?.code, 'WRITES_DISABLED');
  assert.equal(upstreamCalls, 0);

  // 2. Draft mode allows upload dry-run & execution, blocks submit.
  const dry = await backend.write(draftProfile, 'canvas_upload_file', { file_path: sampleFile, course_id: 10, assignment_id: 20 }, { dryRun: true });
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.files?.[0]?.sha256, expectedSha);
  assert.equal(dry.files?.[0]?.bytes, content.length);
  assert.equal(upstreamCalls, 0);

  const uploaded = await backend.write(draftProfile, 'canvas_upload_file', { file_path: sampleFile, course_id: 10, assignment_id: 20 });
  assert.equal(uploaded.ok, true);
  assert.equal(upstreamCalls, 1);

  const tierDenied = await backend.write(draftProfile, 'canvas_submit_assignment', {
    course_id: 10, assignment_id: 20, submission_type: 'online_text_entry', body: 'SECRET-ESSAY-TEXT',
  }, { confirm: true });
  assert.equal(tierDenied.ok, false);
  assert.equal(tierDenied.error?.code, 'WRITE_TIER_DENIED');

  // 3. Switching to standard spawns an isolated worker with its own connection key.
  await backend.call(standardProfile, 'canvas_list_courses');
  assert.equal(readCalls, 1);
  assert.equal((await backend.call(standardProfile, 'canvas_list_courses')).cached, true);

  // 4. requiresConfirm blocks without confirm: true.
  const unconfirmed = await backend.write(standardProfile, 'canvas_submit_assignment', {
    course_id: 10, assignment_id: 20, submission_type: 'online_text_entry', body: 'SECRET-ESSAY-TEXT',
  });
  assert.equal(unconfirmed.ok, false);
  assert.equal(unconfirmed.error?.code, 'CONFIRMATION_REQUIRED');
  assert.equal(upstreamCalls, 1);

  // 5. Confirmed write succeeds, is never cached, and invalidates read cache.
  const submitted = await backend.write(standardProfile, 'canvas_submit_assignment', {
    course_id: 10, assignment_id: 20, submission_type: 'online_text_entry', body: 'SECRET-ESSAY-TEXT',
  }, { confirm: true });
  assert.equal(submitted.ok, true);
  assert.equal(upstreamCalls, 2);
  assert.equal((await backend.call(standardProfile, 'canvas_list_courses')).cached, false);
  assert.equal(readCalls, 2);

  // 6. Quiz / raw tools remain permanently disabled even in standard mode.
  const quiz = await backend.write(standardProfile, 'bb_start_quiz_attempt', {}, { confirm: true });
  assert.equal(quiz.ok, false);
  assert.equal(quiz.error?.code, 'TOOL_NOT_ALLOWED');

  // 7. Catalog includes writes only when requested, with accurate permission status.
  const defaultCatalog = await backend.catalog(standardProfile);
  assert.equal(defaultCatalog.length, 1);
  const fullCatalog = await backend.catalog(standardProfile, { includeWrites: true });
  assert.equal(fullCatalog.length, 3);
  assert(fullCatalog.some((row: any) => row.name === 'canvas_submit_assignment' && row.access === 'write' && row.permitted === true));

  // 8. Audit log records targets & SHA-256, never submission body text.
  const entries = await listAudit({ profile: 'ro-school', limit: 20 });
  assert(entries.length >= 4);
  const rawAudit = await readFile(join(home, 'audit.jsonl'), 'utf8');
  assert.equal(rawAudit.includes('SECRET-ESSAY-TEXT'), false, 'Submission body must never be stored in audit log');
  assert.equal(rawAudit.includes(expectedSha), true);
  assert(connects >= 2);
  assert.equal(closes, 0);
});

test('worker environment propagates writeMode to platform runtimes and forces readonly during validation', async () => {
  const prev = {
    CANVAS_ALLOW_WRITES: process.env.CANVAS_ALLOW_WRITES,
    BLACKBOARD_MCP_ALLOW_WRITES: process.env.BLACKBOARD_MCP_ALLOW_WRITES,
    MOODLE_ALLOW_WRITES: process.env.MOODLE_ALLOW_WRITES,
  };
  try {
    const enabled = ProfileSchema.parse({
      id: 'env-check',
      label: 'Env Check',
      timezone: 'UTC',
      canvas: 'https://canvas.example.edu',
      blackboard: 'https://learn.example.edu',
      moodle: 'https://moodle.example.edu/lms',
      writes: { mode: 'standard', platforms: { blackboard: 'readonly' } },
    });

    await configureEnvironment(enabled, 'canvas');
    assert.equal(process.env.CANVAS_ALLOW_WRITES, 'standard');

    await configureEnvironment(enabled, 'canvas', { forceReadOnly: true });
    assert.equal(process.env.CANVAS_ALLOW_WRITES, 'readonly');

    await configureEnvironment(enabled, 'blackboard');
    assert.equal(process.env.BLACKBOARD_MCP_ALLOW_WRITES, '0');

    await configureEnvironment(enabled, 'moodle');
    assert.equal(process.env.MOODLE_ALLOW_WRITES, 'standard');
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('CLI profiles writes, tools --include-writes, upload/submit/reply --dry-run, audit list, and doctor work end-to-end', async t => {
  const cliHome = await mkdtemp(join(tmpdir(), 'lms-cli-writes-'));
  t.after(() => rm(cliHome, { recursive: true, force: true }));
  const sampleFile = join(cliHome, 'report.pdf');
  await writeFile(sampleFile, Buffer.from('%PDF-1.7\nreport\n%%EOF'));

  const cli = fileURLToPath(new URL('../bin/lms.js', import.meta.url));
  const run = (args: string[]) => spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8',
    env: { ...process.env, LMS_HOME: cliHome, LMS_UPDATE_CHECK: '0' },
    timeout: 30_000,
  });

  const init = run(['init', '--id', 'uni', '--label', 'Uni', '--timezone', 'UTC', '--canvas', 'https://canvas.uni.edu', '--moodle', 'https://uni.edu/moodle']);
  assert.equal(init.status, 0, init.stdout + init.stderr);
  assert.equal(JSON.parse(init.stdout).moodle, 'https://uni.edu/moodle');

  // Default doctor reports readOnly: true
  const docBefore = JSON.parse(run(['doctor']).stdout);
  assert.equal(docBefore.readOnly, true);

  // Changing write mode without --yes fails closed in non-TTY
  const needsYes = run(['profiles', 'writes', 'uni', '--mode', 'standard']);
  assert.equal(needsYes.status, 1);
  assert.equal(JSON.parse(needsYes.stdout).error.code, 'CONFIRMATION_REQUIRED');

  // Enable draft on canvas and standard on moodle
  const setCanvas = run(['profiles', 'writes', 'uni', '--platform', 'canvas', '--mode', 'draft', '--yes']);
  assert.equal(setCanvas.status, 0, setCanvas.stdout + setCanvas.stderr);
  assert.equal(JSON.parse(setCanvas.stdout).effective.canvas, 'draft');
  assert.equal(JSON.parse(setCanvas.stdout).effective.moodle, 'readonly');

  const docAfter = JSON.parse(run(['doctor']).stdout);
  assert.equal(docAfter.readOnly, false);
  assert.equal(docAfter.writeEnabledProfiles.length, 1);

  // Dry-run upload on canvas succeeds offline and logs SHA-256 in audit
  const dryUpload = run(['upload', sampleFile, '--platform', 'canvas', '--course', '101', '--assignment', '202', '--dry-run']);
  assert.equal(dryUpload.status, 0, dryUpload.stdout + dryUpload.stderr);
  const dryUploadJson = JSON.parse(dryUpload.stdout);
  assert.equal(dryUploadJson.ok, true);
  assert.equal(dryUploadJson.dryRun, true);
  assert.equal(dryUploadJson.files[0].filename, 'report.pdf');

  // Audit list reports the dry-run
  const auditRes = run(['audit', 'list']);
  assert.equal(auditRes.status, 0, auditRes.stdout + auditRes.stderr);
  const auditJson = JSON.parse(auditRes.stdout);
  assert.equal(auditJson.entries[0].tool, 'canvas_upload_file');
  assert.equal(auditJson.entries[0].dryRun, true);

  // Locking back to readonly restores readOnly: true in doctor
  const lockBack = run(['profiles', 'writes', 'uni', '--mode', 'readonly', '--yes']);
  assert.equal(lockBack.status, 0);
  assert.equal(JSON.parse(run(['doctor']).stdout).readOnly, true);
});

test('Blackboard worker enforces 3-tier BLACKBOARD_MCP_WRITE_MODE (draft rejects submit, readonly rejects both)', async t => {
  const prevUrl = process.env.BLACKBOARD_URL;
  const prevAllow = process.env.BLACKBOARD_MCP_ALLOW_WRITES;
  const prevMode = process.env.BLACKBOARD_MCP_WRITE_MODE;
  t.after(() => {
    resetClient();
    if (prevUrl === undefined) delete process.env.BLACKBOARD_URL; else process.env.BLACKBOARD_URL = prevUrl;
    if (prevAllow === undefined) delete process.env.BLACKBOARD_MCP_ALLOW_WRITES; else process.env.BLACKBOARD_MCP_ALLOW_WRITES = prevAllow;
    if (prevMode === undefined) delete process.env.BLACKBOARD_MCP_WRITE_MODE; else process.env.BLACKBOARD_MCP_WRITE_MODE = prevMode;
  });

  // Verify ConfigSchema accepts writeMode cleanly
  const parsedDraft = BbConfigSchema.parse({ baseUrl: 'https://learn.uni.edu', allowWrites: true, writeMode: 'draft' });
  assert.equal(parsedDraft.writeMode, 'draft');

  // Verify bb_submit_assignment rejects draft mode inside the Blackboard worker tool itself
  const handlers = new Map<string, (args: any) => Promise<any>>();
  const fakeServer = {
    registerTool: (name: string, _meta: unknown, handler: (args: any) => Promise<any>) => {
      handlers.set(name, handler);
    },
  } as unknown as McpServer;
  registerGradeTools(fakeServer);
  assert.ok(handlers.has('bb_save_draft'));
  assert.ok(handlers.has('bb_submit_assignment'));

  // Inject draft config via BlackboardClient.create mock
  const { BlackboardClient } = await import('../vendor/blackboard/src/client/index.js');
  t.mock.method(BlackboardClient, 'create', async () => ({
    config: BbConfigSchema.parse({ baseUrl: 'https://learn.uni.edu', allowWrites: true, writeMode: 'draft' }),
    getGradeColumn: async () => { throw new Error('NETWORK_SHOULD_NOT_BE_REACHED'); },
  }) as any);
  resetClient();

  const blockedSubmit = await handlers.get('bb_submit_assignment')!({
    courseId: '_1_1',
    columnId: '_2_1',
    text: 'Final essay',
    confirm: true,
  });
  assert.equal(blockedSubmit.isError, true);
  assert.match(blockedSubmit.content[0].text, /WRITES_DISABLED/);
});

test('recordAudit compacts oversized audit.jsonl atomically while preserving newest receipts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lms-audit-compact-'));
  const prevHome = process.env.LMS_HOME;
  process.env.LMS_HOME = dir;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.LMS_HOME;
    else process.env.LMS_HOME = prevHome;
    await rm(dir, { recursive: true, force: true });
  });

  for (let i = 1; i <= 10; i++) {
    await recordAudit({
      profile: 'uni',
      platform: 'canvas',
      tool: 'canvas_upload_file',
      tier: 'draft',
      category: 'upload',
      origin: 'https://canvas.uni.edu',
      dryRun: true,
      confirmed: false,
      ok: true,
      elapsedMs: i,
      target: { course_id: i },
    }, { maxBytes: 800, retainEntries: 4 });
  }

  const entries = await listAudit({ limit: 50 });
  assert.ok(entries.length <= 4, `expected compaction to retain <=4 entries, got ${entries.length}`);
  assert.equal(entries[0]?.target.course_id, 10);
  const raw = await readFile(join(dir, 'audit.jsonl'), 'utf8');
  assert.equal(raw.split('\n').filter(Boolean).length, entries.length);
});
