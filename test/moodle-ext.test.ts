import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MoodleClient, MoodleError, saveMoodleFile } from '../vendor/moodle/src/index.js';
import { cookieHeader } from '../src/auth/cookies.js';
import { ProfileSchema } from '../src/config.js';
import { matchesBaseUrl, probeUrlFor } from '../src/url.js';

const subpathOrigin = 'https://elearning.school.example.edu/moodle';

test('Moodle supports subpath URLs and custom MoodleSession* cookie prefixes while preserving isolation', () => {
  const profile = ProfileSchema.parse({
    id: 'moodle-subpath',
    label: 'Subpath Uni',
    timezone: 'Asia/Shanghai',
    moodle: 'https://elearning.school.example.edu/moodle/',
  });
  assert.equal(profile.moodle, subpathOrigin);
  assert.equal(probeUrlFor(profile.moodle!, '/my/'), 'https://elearning.school.example.edu/moodle/my/');
  assert.equal(matchesBaseUrl('https://elearning.school.example.edu/moodle/my/', profile.moodle!), true);
  assert.equal(matchesBaseUrl('https://elearning.school.example.edu/other/my/', profile.moodle!), false);

  // Canvas still rejects subpaths (supportsSubpath: false)
  assert.equal(ProfileSchema.safeParse({
    id: 'canvas-bad', label: 'Bad', timezone: 'UTC', canvas: 'https://canvas.school.edu/subpath',
  }).success, false);

  // Custom $CFG->sessioncookie prefix (e.g., MoodleSessionprod) must pass!
  const customCookie = {
    name: 'MoodleSessionprod2026',
    value: 'synthetic-session-val',
    domain: 'elearning.school.example.edu',
    path: '/moodle/',
    secure: true,
  };
  assert.equal(cookieHeader('moodle', subpathOrigin, [customCookie]), 'MoodleSessionprod2026=synthetic-session-val');
  // Cookie scoped to a sibling subpath must NOT match /moodle/my/
  assert.equal(cookieHeader('moodle', subpathOrigin, [{ ...customCookie, path: '/other/' }]), null);
  // Unrelated cookie must still be excluded
  assert.equal(cookieHeader('moodle', subpathOrigin, [{ ...customCookie, name: 'other_session' }]), null);
});

test('MoodleClient preserves subpath prefix across REST, AJAX, and generated course/file URLs', async () => {
  const seenPaths: string[] = [];
  const client = new MoodleClient({
    baseUrl: subpathOrigin,
    token: 'synthetic-token',
    fetcher: async (input, init) => {
      const url = new URL(String(input));
      seenPaths.push(url.pathname);
      const params = new URLSearchParams(String(init?.body ?? ''));
      const fn = params.get('wsfunction');
      if (fn === 'core_webservice_get_site_info') return Response.json({ userid: 5, sitename: 'Subpath Moodle' });
      if (fn === 'core_enrol_get_users_courses') return Response.json([{ id: 12, fullname: 'Math 101' }]);
      if (fn === 'core_course_get_contents') {
        return Response.json([{
          id: 1,
          name: 'Week 1',
          modules: [{
            id: 99,
            name: 'Slides',
            contents: [
              { type: 'file', filename: 'w1.pdf', fileurl: `${subpathOrigin}/webservice/pluginfile.php/12/mod_resource/content/1/w1.pdf?token=LEAK` },
              { type: 'file', filename: 'external.pdf', fileurl: 'https://evil.example/pluginfile.php/1/a.pdf' },
            ],
          }],
        }]);
      }
      throw new Error(`Unexpected fn: ${fn}`);
    },
  });

  const site = await client.getSiteInfo();
  assert.equal(site.siteurl, subpathOrigin);
  const courses = await client.listCourses();
  assert.equal(courses.courses[0]?.url, `${subpathOrigin}/course/view.php?id=12`);
  const contents = await client.getCourseContents(12);
  assert.equal(contents.sections[0]?.modules[0]?.contents[0]?.file_url, `${subpathOrigin}/webservice/pluginfile.php/12/mod_resource/content/1/w1.pdf`);
  assert.equal(contents.sections[0]?.modules[0]?.contents[1]?.file_url, undefined, 'Off-origin file URLs must be stripped');
  assert(seenPaths.every(p => p === '/moodle/webservice/rest/server.php'));
});

test('Moodle download streams original bytes with POST token body, anti-SSRF path checks, and off-origin credential stripping', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'moodle-dl-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pdf = Buffer.from('%PDF-1.7\nMoodle handout\n%%EOF');
  const expectedSha = createHash('sha256').update(pdf).digest('hex');

  // Token mode: rewrites /pluginfile.php/ -> /webservice/pluginfile.php/, sends token in POST body (never query!)
  const tokenRequests: Array<{ url: URL; method: string; body: string }> = [];
  const tokenClient = new MoodleClient({
    baseUrl: subpathOrigin,
    token: 'synthetic-secret-token',
    fetcher: async (input, init) => {
      const url = new URL(String(input));
      tokenRequests.push({ url, method: init?.method ?? 'GET', body: String(init?.body ?? '') });
      return new Response(pdf, { headers: { 'content-type': 'application/pdf', 'content-length': String(pdf.length) } });
    },
  });

  const saved = await saveMoodleFile(tokenClient, {
    file_url: `${subpathOrigin}/pluginfile.php/12/mod_resource/content/1/handout.pdf`,
    directory: dir,
  });
  assert.equal(saved.filename, 'handout.pdf');
  assert.equal(saved.sha256, expectedSha);
  assert.deepEqual(await readFile(saved.path), pdf);
  assert.equal(tokenRequests[0]!.url.pathname, '/moodle/webservice/pluginfile.php/12/mod_resource/content/1/handout.pdf');
  assert.equal(tokenRequests[0]!.url.search, '');
  assert.equal(tokenRequests[0]!.method, 'POST');
  assert.match(tokenRequests[0]!.body, /token=synthetic-secret-token/);

  // Anti-SSRF: rejects off-origin and non-pluginfile Moodle paths
  await assert.rejects(saveMoodleFile(tokenClient, { file_url: 'https://other.edu/pluginfile.php/1/a.pdf', directory: dir }), /DOWNLOAD_INPUT/);
  await assert.rejects(saveMoodleFile(tokenClient, { file_url: `${subpathOrigin}/admin/index.php`, directory: dir }), /DOWNLOAD_INPUT/);

  // Cookie mode: strips Cookie on off-origin CDN redirect
  const cookieHops: Array<{ url: string; headers: Record<string, string> }> = [];
  const cookieClient = new MoodleClient({
    baseUrl: subpathOrigin,
    cookie: 'MoodleSessionprod=abc',
    fetcher: async (input, init) => {
      const url = String(input);
      cookieHops.push({ url, headers: (init?.headers ?? {}) as Record<string, string> });
      if (url.startsWith(subpathOrigin)) {
        return new Response(null, { status: 302, headers: { location: 'https://cdn.example.net/blob/handout.pdf' } });
      }
      return new Response(pdf, { headers: { 'content-type': 'application/pdf' } });
    },
  });
  const saved2 = await saveMoodleFile(cookieClient, {
    file_url: `${subpathOrigin}/webservice/pluginfile.php/12/mod_resource/content/1/handout.pdf`,
    directory: dir,
  });
  assert.equal(saved2.filename, 'handout (1).pdf', 'Existing file must be preserved');
  assert.equal(cookieHops[0]!.headers.Cookie, 'MoodleSessionprod=abc');
  assert.equal(cookieHops[1]!.headers.Cookie, undefined, 'Off-origin CDN redirect must never receive Moodle cookie');
});

test('Moodle writes enforce writeMode, upload to private draft area, save draft, submit, and reply to forums', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'moodle-write-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, 'hw2.pdf');
  await writeFile(filePath, Buffer.from('%PDF-1.7\nhw2\n%%EOF'));

  // Readonly client blocks all write operations
  const roClient = new MoodleClient({ baseUrl: subpathOrigin, token: 'tok', writeMode: 'readonly', fetcher: async () => Response.json({}) });
  await assert.rejects(roClient.uploadDraftFile({ file_path: filePath }), (e: MoodleError) => e.code === 'WRITES_DISABLED');
  await assert.rejects(roClient.saveAssignmentDraft({ assignment_id: 5, text: 'draft' }), (e: MoodleError) => e.code === 'WRITES_DISABLED');

  // Draft client allows draft upload + saveAssignmentDraft, blocks submit + reply
  const draftClient = new MoodleClient({
    baseUrl: subpathOrigin,
    token: 'tok',
    writeMode: 'draft',
    fetcher: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/moodle/webservice/upload.php') {
        assert.equal(url.search, '', 'token must be in FormData body, never query string');
        assert(init?.body instanceof FormData);
        assert.equal((init.body as FormData).get('token'), 'tok');
        assert.equal((init.body as FormData).get('filearea'), 'draft');
        return Response.json([{ itemid: 424242, filename: 'hw2.pdf', filepath: '/', filesize: 18 }]);
      }
      if (url.pathname === '/moodle/webservice/rest/server.php') {
        const params = new URLSearchParams(String(init?.body ?? ''));
        assert.equal(params.get('wsfunction'), 'mod_assign_save_submission');
        assert.equal(params.get('plugindata[files_filemanager]'), '424242');
        return Response.json([]);
      }
      throw new Error(`Unexpected: ${url.pathname}`);
    },
  });

  const savedDraft = await draftClient.saveAssignmentDraft({ assignment_id: 55, text: '<p>Draft text</p>', file_paths: [filePath] });
  assert.equal(savedDraft.saved, true);
  assert.equal(savedDraft.draft_itemid, 424242);
  assert.equal(savedDraft.uploaded_files.length, 1);

  await assert.rejects(draftClient.submitAssignment({ assignment_id: 55, confirm: true }), (e: MoodleError) => e.code === 'WRITES_DISABLED');
  await assert.rejects(draftClient.replyDiscussion({ post_id: 7, subject: 'Re', message: 'Hi', confirm: true }), (e: MoodleError) => e.code === 'WRITES_DISABLED');

  // Standard client allows submit + forum reply (with confirm: true), still rejects unreviewed functions
  const calledFns: string[] = [];
  const stdClient = new MoodleClient({
    baseUrl: subpathOrigin,
    token: 'tok',
    writeMode: 'standard',
    fetcher: async (_input, init) => {
      const params = new URLSearchParams(String(init?.body ?? ''));
      const fn = params.get('wsfunction')!;
      calledFns.push(fn);
      if (fn === 'mod_forum_add_discussion_post') return Response.json({ postid: 999, warnings: [] });
      return Response.json([]);
    },
  });

  await assert.rejects(stdClient.submitAssignment({ assignment_id: 55, confirm: false }), (e: MoodleError) => e.code === 'CONFIRMATION_REQUIRED');
  const submitted = await stdClient.submitAssignment({ assignment_id: 55, draft_itemid: 424242, confirm: true });
  assert.equal(submitted.submitted, true);
  assert.deepEqual(calledFns, ['mod_assign_save_submission', 'mod_assign_submit_for_grading']);

  const replied = await stdClient.replyDiscussion({ post_id: 7, subject: 'Re: Lab 2', message: 'Confirmed!', confirm: true });
  assert.equal(replied.posted, true);
  assert.equal(replied.post_id, 999);

  // Quiz attempts remain strictly blocked even in standard mode
  await assert.rejects(stdClient.callWriteFunction('mod_quiz_start_attempt', {}, 'standard'), (e: MoodleError) => e.code === 'TOOL_NOT_ALLOWED');
});
