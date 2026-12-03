import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { detectSchoolUrl, isPublicHostname, looksLikeSchoolUrl, suggestTimezoneForHost } from '../src/detect.js';
import { detectInstalledClients } from '../src/clients.js';
import { addProfile, attachProfilePlatforms, exportSchoolPreset, loadConfig, removeProfile } from '../src/config.js';
import { SchoolCatalogEntrySchema } from '../src/school-catalog.js';
import { chooseProfile } from '../src/setup.js';
import { attachProfileWithVault, Vault } from '../src/vault.js';
import { listItems, upsertItems } from '../src/items.js';
import { LmsError } from '../src/errors.js';

test('detectSchoolUrl extracts clean base URLs, subpaths, presets, and TLD timezones offline while blocking SSRF targets', async () => {
  // 1. Canvas course URL -> strips /courses/...
  const canvasRes = await detectSchoolUrl('https://canvas.example.edu/courses/12345/assignments/99?tab=1', { offline: true });
  assert.equal(canvasRes.platform, 'canvas');
  assert.equal(canvasRes.baseUrl, 'https://canvas.example.edu');
  assert.equal(canvasRes.confidence, 'high');

  // 2. Blackboard Ultra URL on .ac.uk -> extracts root + suggests Europe/London
  const bbRes = await detectSchoolUrl('https://learn.example.ac.uk/ultra/courses/_123_1/outline', { offline: true });
  assert.equal(bbRes.platform, 'blackboard');
  assert.equal(bbRes.baseUrl, 'https://learn.example.ac.uk');
  assert.equal(bbRes.suggestedTimezone, 'Europe/London');
  assert.equal(bbRes.timezoneSource, 'tld');

  // 3. Moodle subpath URL on .edu.cn -> preserves /moodle subpath + suggests Asia/Shanghai
  const moodleRes = await detectSchoolUrl('https://elearn.example.edu.cn/moodle/course/view.php?id=42', { offline: true });
  assert.equal(moodleRes.platform, 'moodle');
  assert.equal(moodleRes.baseUrl, 'https://elearn.example.edu.cn/moodle');
  assert.equal(moodleRes.suggestedTimezone, 'Asia/Shanghai');

  // 4. Bare domain without scheme works cleanly (both path and known platform hostnames)
  assert.equal(looksLikeSchoolUrl('canvas.example.edu.hk/courses/8'), true);
  assert.equal(looksLikeSchoolUrl('moodle.example.edu.hk'), true);
  assert.equal(looksLikeSchoolUrl('blackboard.example.edu'), true);
  assert.equal(looksLikeSchoolUrl('Hong Kong'), false);
  assert.equal(looksLikeSchoolUrl('mit.edu'), false);
  const bare = await detectSchoolUrl('canvas.example.edu.hk/courses/8', { offline: true });
  assert.equal(bare.platform, 'canvas');
  assert.equal(bare.baseUrl, 'https://canvas.example.edu.hk');
  assert.equal(bare.suggestedTimezone, 'Asia/Hong_Kong');

  // 4b. http:// with default port :80 upgrades cleanly to https:// without keeping :80
  const upgraded = await detectSchoolUrl('http://canvas.example.edu:80/courses/1', { offline: true });
  assert.equal(upgraded.platform, 'canvas');
  assert.equal(upgraded.baseUrl, 'https://canvas.example.edu');

  // 5. Pasting any PolyU URL matches the full preset with both platforms
  const presetMatch = await detectSchoolUrl('https://learn.polyu.edu.hk/ultra/stream', { offline: true });
  assert.equal(presetMatch.matchedPreset?.name, 'polyu');
  assert.equal(presetMatch.platforms.canvas, 'https://canvas.polyu.edu.hk');
  assert.equal(presetMatch.platforms.blackboard, 'https://learn.polyu.edu.hk');
  assert.equal(presetMatch.timezoneSource, 'preset');

  // 6. Anti-SSRF: rejects loopback, private IP, IPv6 brackets, .local, credentials
  for (const bad of [
    'http://127.0.0.1/moodle',
    'https://[::1]/moodle',
    'https://localhost/login',
    'https://10.0.0.1/courses/1',
    'https://intranet.local/lms',
    'https://me:secret@canvas.example.edu',
  ]) {
    await assert.rejects(detectSchoolUrl(bad, { offline: true }), (e: LmsError) => e.code === 'BAD_INPUT');
  }
  assert.equal(isPublicHostname('127.0.0.1'), false);
  assert.equal(isPublicHostname('[::1]'), false);
  assert.equal(isPublicHostname('school.edu.sg'), true);
  assert.equal(suggestTimezoneForHost('lms.nus.edu.sg').timezone, 'Asia/Singapore');
});

test('detectSchoolUrl safely probes ambiguous custom domains without sending credentials or following redirects', async () => {
  // Moodle custom domain (no "moodle" in hostname) identified via Set-Cookie + <title> with HTML entities
  const moodleDetected = await detectSchoolUrl('https://ole.customuni.edu.hk', {
    fetcher: async (input, init) => {
      assert.equal(init?.credentials, 'omit');
      assert.equal(init?.redirect, 'manual');
      const url = String(input);
      if (url === 'https://ole.customuni.edu.hk/') {
        return new Response('<html><head><title>Log in to the site &#8211; St. John&#39;s &amp; Uni OLE</title></head><body><input name="logintoken"></body></html>', {
          headers: { 'content-type': 'text/html', 'set-cookie': 'MoodleSessionole=abc; Secure; Path=/' },
        });
      }
      throw new Error(`Unexpected probe: ${url}`);
    },
  });
  assert.equal(moodleDetected.platform, 'moodle');
  assert.equal(moodleDetected.suggestedLabel, "St. John's & Uni OLE");
  assert.equal(moodleDetected.suggestedTimezone, 'Asia/Hong_Kong');
  assert.equal(moodleDetected.probed, true);

  // Blackboard custom domain pasted with a page file (/portal.html) still probes origin cleanly
  const bbDetected = await detectSchoolUrl('https://portal.customuni.edu.au/portal.html', {
    fetcher: async input => {
      const url = String(input);
      if (url === 'https://portal.customuni.edu.au/') return new Response('<html><title>Portal</title></html>');
      if (url.endsWith('/api/v1/users/self/profile')) return new Response('Not Found', { status: 404 });
      if (url.endsWith('/learn/api/v1/system/version')) return Response.json({ learn: { major: 3900 } });
      return new Response('', { status: 404 });
    },
  });
  assert.equal(bbDetected.platform, 'blackboard');
  assert.equal(bbDetected.baseUrl, 'https://portal.customuni.edu.au');
  assert.equal(bbDetected.suggestedTimezone, 'Australia/Sydney');

  // Spoofed instructure.com in redirect query string must NOT misclassify a non-Canvas portal as Canvas
  const spoofed = await detectSchoolUrl('https://portal.otheruni.edu/', {
    fetcher: async input => {
      const url = String(input);
      if (url === 'https://portal.otheruni.edu/') {
        return new Response('', { status: 302, headers: { location: 'https://sso.otheruni.edu/auth?ref=instructure.com' } });
      }
      return new Response('', { status: 404 });
    },
  });
  assert.equal(spoofed.platform, null);

  // Localized login boilerplate titles are stripped cleanly, and standalone login titles fall back to hostname
  const zhTitle = await detectSchoolUrl('https://elearn.example-uni.edu.cn/', {
    fetcher: async input => {
      if (String(input) === 'https://elearn.example-uni.edu.cn/') {
        return new Response('<html><head><title>\u767b\u5f55 \uff1a Example CN University</title></head><body><input name="logintoken"></body></html>', {
          headers: { 'content-type': 'text/html', 'set-cookie': 'MoodleSession=abc; Secure; Path=/' },
        });
      }
      return new Response('', { status: 404 });
    },
  });
  assert.equal(zhTitle.platform, 'moodle');
  assert.equal(zhTitle.suggestedLabel, 'Example CN University');

  const zhOnlyBoilerplate = await detectSchoolUrl('https://sso-lms.example-uni.edu.cn/', {
    fetcher: async input => {
      if (String(input) === 'https://sso-lms.example-uni.edu.cn/') {
        return new Response('<html><head><title>\u7edf\u4e00\u8eab\u4efd\u8ba4\u8bc1</title></head><body><input name="logintoken"></body></html>', {
          headers: { 'content-type': 'text/html', 'set-cookie': 'MoodleSession=abc; Secure; Path=/' },
        });
      }
      return new Response('', { status: 404 });
    },
  });
  assert.equal(zhOnlyBoilerplate.suggestedLabel, 'sso-lms.example-uni.edu.cn');
});

test('detectInstalledClients inspects local client presence cleanly without side effects', () => {
  const mockHome = '/mock-home';
  const existing = new Set([join(mockHome, '.claude.json'), join(mockHome, '.cursor')]);
  const detected = detectInstalledClients({
    home: mockHome,
    env: { PATH: '' },
    platform: 'linux',
    hasFile: p => existing.has(p),
  });
  assert.equal(detected.codex, false);
  assert.equal(detected.claude, true);
  assert.equal(detected.cursor, true);
  assert.deepEqual(detected.detected, ['claude', 'cursor']);
});

test('profile attach, remove, and exportSchoolPreset support multi-platform upgrades and community sharing', async t => {
  const home = await mkdtemp(join(tmpdir(), 'lms-profile-ux-'));
  const prevHome = process.env.LMS_HOME;
  process.env.LMS_HOME = home;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.LMS_HOME;
    else process.env.LMS_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
  });

  await addProfile({ id: 'uni-a', label: 'Uni A', timezone: 'Asia/Hong_Kong', canvas: 'https://canvas.unia.edu.hk' });
  await addProfile({ id: 'uni-b', label: 'Uni B', timezone: 'UTC', moodle: 'https://moodle.unib.edu' });

  // Attach second platform (Moodle subpath) to uni-a
  const attached = await attachProfilePlatforms('uni-a', { moodle: 'https://elearn.unia.edu.hk/moodle/' });
  assert.equal(attached.profile.moodle, 'https://elearn.unia.edu.hk/moodle');
  assert.equal(attached.profile.canvas, 'https://canvas.unia.edu.hk');

  // Refuses overwriting existing platform without replace: true
  await assert.rejects(
    attachProfilePlatforms('uni-a', { canvas: 'https://canvas2.unia.edu.hk' }),
    (e: LmsError) => e.code === 'PLATFORM_EXISTS',
  );
  const replaced = await attachProfilePlatforms('uni-a', { canvas: 'https://canvas2.unia.edu.hk' }, { replace: true });
  assert.equal(replaced.profile.canvas, 'https://canvas2.unia.edu.hk');

  // Exported preset validates strictly against SchoolCatalogEntrySchema and has zero secrets
  const preset = exportSchoolPreset(replaced.profile, { aliases: ['\u7532\u5927\u5b66', 'UniA'], region: 'hk', authHint: 'Entra SSO' });
  const validated = SchoolCatalogEntrySchema.parse(preset);
  assert.equal(validated.region, 'HK');
  assert.deepEqual(validated.aliases, ['\u7532\u5927\u5b66', 'UniA']);

  // Removing active profile promotes the next profile cleanly
  const removed = await removeProfile('uni-a');
  assert.equal(removed.removed.id, 'uni-a');
  assert.equal(removed.active, 'uni-b');
  assert.equal((await loadConfig()).profiles.length, 1);
});

test('0-to-1 CLI onboarding via --url, detect, attach, export-preset, and remove works for any university', async t => {
  const home = await mkdtemp(join(tmpdir(), 'lms-zero-to-one-'));
  const prevHome = process.env.LMS_HOME;
  process.env.LMS_HOME = home;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.LMS_HOME;
    else process.env.LMS_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
  });

  const cli = fileURLToPath(new URL('../bin/lms.js', import.meta.url));
  const run = (args: string[]) => spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8',
    env: { ...process.env, LMS_HOME: home, LMS_UPDATE_CHECK: '0' },
    timeout: 20_000,
  });

  // 1. lms detect works on a raw Moodle subpath course URL
  const det = run(['detect', 'https://elearning.anyuni.ac.uk/moodle/course/view.php?id=99', '--offline']);
  assert.equal(det.status, 0, det.stdout + det.stderr);
  const detJson = JSON.parse(det.stdout);
  assert.equal(detJson.platform, 'moodle');
  assert.equal(detJson.baseUrl, 'https://elearning.anyuni.ac.uk/moodle');
  assert.equal(detJson.suggestedTimezone, 'Europe/London');

  // 2. One-command setup from a pasted browser URL (no manual --moodle or --timezone needed!)
  const setupRes = run(['setup', '--url', 'https://elearning.anyuni.ac.uk/moodle/my/', '--offline', '--yes', '--no-login', '--client', 'none']);
  assert.equal(setupRes.status, 0, setupRes.stdout + setupRes.stderr);
  const setupJson = JSON.parse(setupRes.stdout);
  assert.equal(setupJson.ok, true);
  assert.equal(setupJson.profile, 'elearning-anyuni-ac-uk');

  // 3. Attach a second platform cleanly using --url auto-detection from a full course link
  const attachRes = run(['profiles', 'attach', 'elearning-anyuni-ac-uk', '--url', 'https://canvas.anyuni.ac.uk/courses/88/files', '--offline']);
  assert.equal(attachRes.status, 0, attachRes.stdout + attachRes.stderr);
  assert.equal(JSON.parse(attachRes.stdout).profile.canvas, 'https://canvas.anyuni.ac.uk');

  // 4. Export sanitized preset JSON ready for $LMS_HOME/schools.json or PR
  const exportRes = run(['profiles', 'export-preset', 'elearning-anyuni-ac-uk', '--alias', 'AnyUni', '--region', 'GB']);
  assert.equal(exportRes.status, 0, exportRes.stdout + exportRes.stderr);
  const exported = JSON.parse(exportRes.stdout).preset;
  assert.equal(exported.platforms.moodle, 'https://elearning.anyuni.ac.uk/moodle');
  assert.equal(exported.platforms.canvas, 'https://canvas.anyuni.ac.uk');

  // 5. Remove profile cleanly
  const rmRes = run(['profiles', 'remove', 'elearning-anyuni-ac-uk', '--yes']);
  assert.equal(rmRes.status, 0, rmRes.stdout + rmRes.stderr);
  assert.equal(JSON.parse(rmRes.stdout).active, null);

  // 6. Interactive chooseProfile with --manual auto-extracts root AND Moodle subpath from pasted course URLs
  const answers = [
    'https://canvas.paste.edu/courses/42/files',
    '',
    'https://elearn.paste.edu.cn/moodle/course/view.php?id=99',
    'America/New_York',
  ];
  const created = await chooseProfile(
    { manual: true },
    async () => answers.shift() ?? '',
    async () => true,
  );
  assert.equal(created.canvas, 'https://canvas.paste.edu');
  assert.equal(created.moodle, 'https://elearn.paste.edu.cn/moodle');
  assert.equal(created.timezone, 'America/New_York');
});

test('attachProfileWithVault preserves unchanged sessions and local items, never copies credentials on --replace, and removeProfile cleans everything', async t => {
  const home = await mkdtemp(join(tmpdir(), 'lms-vault-migrate-'));
  const prevHome = process.env.LMS_HOME;
  process.env.LMS_HOME = home;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.LMS_HOME;
    else process.env.LMS_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
  });

  let memKey: Buffer | null = null;
  const testVault = new Vault({
    get: async () => memKey,
    set: async key => { memKey = key; },
  });

  const initial = await addProfile({
    id: 'dual-uni',
    label: 'Dual Uni',
    timezone: 'Asia/Hong_Kong',
    canvas: 'https://canvas.dual.edu.hk',
  });
  await testVault.write(initial, 'canvas', { kind: 'cookie', value: 'canvas_session=synthetic-ok', validatedAt: '2026-12-01T00:00:00Z' });
  await upsertItems(initial, [{
    id: 'hw-1',
    title: 'Lab 1',
    kind: 'assignment',
    due: '2026-12-10T15:00:00+08:00',
    sources: [{ url: 'https://canvas.dual.edu.hk/courses/1', quote: 'Due Dec 10' }],
  }], testVault);

  // 1. Attaching Moodle preserves existing Canvas session + local items seamlessly!
  const attached = await attachProfileWithVault('dual-uni', { moodle: 'https://elearn.dual.edu.hk/moodle' }, {}, testVault);
  assert.equal(attached.profile.moodle, 'https://elearn.dual.edu.hk/moodle');
  const migratedSession = await testVault.read<{ value: string }>(attached.profile, 'canvas');
  assert.equal(migratedSession?.value.value, 'canvas_session=synthetic-ok');
  assert.equal(await testVault.generation(initial, 'canvas'), null, 'Old vault slot must be cleaned up');
  const migratedItems = await listItems(attached.profile, testVault);
  assert.equal(migratedItems.length, 1);
  assert.equal(migratedItems[0]?.id, 'hw-1');

  // 2. Replacing Canvas URL MUST NOT copy old Canvas session to the new origin, while still preserving items!
  const replaced = await attachProfileWithVault('dual-uni', { canvas: 'https://new-canvas.dual.edu.hk' }, { replace: true }, testVault);
  assert.equal(await testVault.read(replaced.profile, 'canvas'), null, 'Credentials must never copy across a replaced origin');
  assert.equal(await testVault.generation(attached.profile, 'canvas'), null, 'Old replaced-origin credentials must be purged');
  assert.equal((await listItems(replaced.profile, testVault)).length, 1);

  // 3. removeProfile cleans up both platform slots and local encrypted items
  await testVault.write(replaced.profile, 'moodle', { kind: 'token', value: 'synthetic-moodle', validatedAt: '2026-12-01T00:00:00Z' });
  await testVault.removeProfile(replaced.profile);
  assert.equal(await testVault.generation(replaced.profile, 'moodle'), null);
  assert.equal(await testVault.generation(replaced.profile, 'items'), null);
});
