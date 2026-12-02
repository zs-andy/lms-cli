import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { createRegistry, getPlatform, isPlatformEnvironment, platformDefinitions, platformIds, toolPlatform } from '../src/platforms/registry.js';
import { example } from '../src/platforms/_template/index.js';
import { planOverview } from '../src/platforms/overview.js';
import type { PlatformDefinition } from '../src/platforms/types.js';
import { bundledPresetProfile, Platform, ProfileFields, ProfileSchema, platforms } from '../src/config.js';
const polyu = bundledPresetProfile('polyu');
import { isAllowed, platformFor } from '../src/policy.js';
import { Backend } from '../src/backend.js';
import { configureEnvironment, validateCredential } from '../src/adapter.js';
import { LmsError } from '../src/errors.js';

test('registry is the source of platform schemas, config keys and exact tool ownership', () => {
  assert.deepEqual(Platform.options, platformIds);
  for (const definition of platformDefinitions) {
    const profile = ProfileSchema.parse({ id: 'school', label: 'School', timezone: 'UTC', [definition.id]: 'https://school.example.edu/' });
    assert.deepEqual(platforms(profile), [definition.id]);
    assert.equal(profile[definition.id], 'https://school.example.edu');
    assert(definition.id in ProfileFields);
    for (const name of definition.readTools) {
      assert.equal(platformFor(name), definition.id);
      assert(isAllowed(name, definition.id));
      for (const other of platformIds.filter(id => id !== definition.id)) assert.equal(isAllowed(name, other), false);
    }
  }
  for (const name of ['canvas_unknown', 'bb_submit_assignment', 'example_courses', 'constructor', '__proto__']) {
    assert.equal(toolPlatform(name), undefined);
    assert.throws(() => platformFor(name), (e: LmsError) => e.code === 'TOOL_NOT_ALLOWED');
  }
  assert.throws(() => getPlatform('example'), (e: LmsError) => e.code === 'UNSUPPORTED_PLATFORM');
  assert.equal(ProfileSchema.safeParse({ ...polyu, example: 'https://example.edu' }).success, false);
});

test('a third platform follows the same contract without importing or starting its runtime', () => {
  let loaded = false;
  const third = { ...example, loadRuntime: async () => { loaded = true; throw new Error('Must stay lazy'); } };
  const registry = createRegistry([...platformDefinitions, third]);
  assert.equal(registry.byTool.get('example_courses')?.id, 'example');
  assert.equal(registry.byId.get('example')?.label, 'Example LMS');
  assert.equal(loaded, false);
});

test('contribution mistakes fail closed: duplicates, reserved IDs, bad aliases and probes', () => {
  const invalid: PlatformDefinition[] = [
    { ...example, id: 'canvas' },
    { ...example, id: 'profiles' },
    { ...example, id: 'download' },
    { ...example, id: 'some-platform' },
    { ...example, readTools: ['canvas_list_courses'] },
    { ...example, readTools: ['example_courses', 'example_courses'] },
    { ...example, localFileTools: ['example_download'], aliases: { download: 'example_download' } },
    { ...example, aliases: { write: 'example_submit' } },
    { ...example, probes: { ...example.probes, identity: { tool: 'example_unknown' } } },
    { ...example, environmentPrefixes: ['LMS_'] },
    { ...example, environmentPrefixes: [] },
    { ...example, login: { ...example.login, cookieNames: /example_session/g } },
    { ...example, login: { ...example.login, probePath: '//outside.example.edu/me' } },
    { ...example, detect: { probes: [{ path: '//outside.example.edu/probe', match: () => null }] } },
  ];
  for (const definition of invalid) assert.throws(() => createRegistry([...platformDefinitions, definition]), /Invalid platform/);
});

test('overview composes more than eight reads and reports unsupported platforms explicitly', () => {
  const now = new Date('2026-09-21T12:00:00Z');
  const third: PlatformDefinition = { ...example, overview: () => ({ calls: [{ tool: 'example_courses' }], scope: { courseListOnly: true } }) };
  const combined = planOverview([...platformDefinitions, third], 14, now);
  assert.equal(combined.calls.length, 13);
  assert.deepEqual(combined.unsupportedPlatforms, []);
  assert.deepEqual(combined.scope.platforms.example, { courseListOnly: true });
  assert.deepEqual(combined.calls.find(call => call.tool === 'canvas_list_calendar_events')?.args, { start_date: '2026-09-21', end_date: '2026-10-05' });
  assert.deepEqual(combined.calls.find(call => call.tool === 'moodle_list_calendar_events')?.args, { days_ahead: 14, days_back: 0, limit: 50 });
  const missing = planOverview([example], 14, now);
  assert.deepEqual(missing.calls, []);
  assert.deepEqual(missing.unsupportedPlatforms, ['example']);
  assert.deepEqual(missing.scope.platforms.example, { supported: false, reason: 'No reviewed overview plan is available.' });
  for (const calls of [[], [{ tool: 'bb_submit_assignment' }], Array.from({ length: 9 }, () => ({ tool: 'example_courses' }))]) {
    assert.throws(() => planOverview([{ ...third, overview: () => ({ calls, scope: {} }) }], 14), (e: LmsError) => e.code === 'INVALID_PLATFORM_PLAN');
  }
});

test('backend filters foreign tools from each connector and does not guess a denied tool owner', async () => {
  const tools = ['canvas_list_courses', 'bb_list_courses', 'example_courses', 'bb_submit_assignment'].map(name => ({ name, inputSchema: { type: 'object' as const } }));
  const backend = new Backend(async () => ({ tools, call: async () => ({ content: [] }), close: async () => {} }), async () => 'synthetic');
  try {
    const catalog = await backend.catalog(polyu);
    assert.deepEqual(catalog.map(row => [row.platform, row.name]), [['canvas', 'canvas_list_courses'], ['blackboard', 'bb_list_courses']]);
    const result = await backend.batch(polyu, [{ tool: 'canvas_unknown' }, { tool: 'constructor' }]);
    assert(result.results.every(row => row.platform === null && row.error?.code === 'TOOL_NOT_ALLOWED'));
  } finally { await backend.close(); }
});

test('worker setup scrubs every upstream environment namespace, not just the chosen platform', async () => {
  const keys = ['CANVAS_COOKIE', 'BLACKBOARD_COOKIE', 'BLACKBOARD_MCP_ALLOW_WRITES', 'MOODLE_COOKIE', 'MOODLE_API_TOKEN', 'MOODLE_BASE_URL', 'CANVAS_BASE_URL', 'CANVAS_NO_KEYCHAIN'];
  const before = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    for (const key of keys) process.env[key] = 'inherited-secret';
    const { context } = await configureEnvironment(polyu, 'canvas');
    assert.equal(context.origin, polyu.canvas);
    assert.equal(process.env.CANVAS_BASE_URL, polyu.canvas);
    assert.equal(process.env.CANVAS_NO_KEYCHAIN, '1');
    for (const key of ['CANVAS_COOKIE', 'BLACKBOARD_COOKIE', 'BLACKBOARD_MCP_ALLOW_WRITES', 'MOODLE_COOKIE', 'MOODLE_API_TOKEN', 'MOODLE_BASE_URL']) assert.equal(process.env[key], undefined);
    assert.equal(isPlatformEnvironment('LMS_HOME'), false);
  } finally {
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
});

test('invalid credentials are rejected before a platform runtime can use them', async () => {
  for (const candidate of [null, { kind: 'other', value: 'x' }, { kind: 'cookie', value: 'x\r\n' }, { kind: 'cookie', value: 'x', userAgent: 'x\r\nInjected: header' }]) {
    await assert.rejects(validateCredential(polyu, 'canvas', candidate as never), (e: LmsError) => e.code === 'BAD_INPUT');
  }
});

test('public core and platform metadata never import vendor implementations directly', async () => {
  for (const directory of ['../src/', '../src/cli/', '../src/auth/']) {
    for (const name of await readdir(new URL(directory, import.meta.url))) {
      if (!name.endsWith('.ts')) continue;
      const source = await readFile(new URL(`${directory}${name}`, import.meta.url), 'utf8');
      assert.doesNotMatch(source, /(?:from\s*|import\s*\()['"][^'"]*vendor\//, `${directory}${name}`);
    }
  }
  for (const { id } of platformDefinitions) {
    const source = await readFile(new URL(`../src/platforms/${id}/index.ts`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /from\s*['"][^'"]*(?:vendor\/|runtime\.js)/, id);
  }
});

test('core routing files stay platform-agnostic with zero hardcoded platform ID branches or school symbols', async () => {
  const cliFiles = (await readdir(new URL('../src/cli/', import.meta.url)))
    .filter(name => name.endsWith('.ts'))
    .map(name => `../src/cli/${name}`);
  const coreFiles = [
    '../src/cli.ts',
    ...cliFiles,
    '../src/mcp.ts',
    '../src/backend.ts',
    '../src/adapter.ts',
    '../src/clients.ts',
    '../src/config.ts',
    '../src/detect.ts',
    '../src/guide.ts',
    '../src/schools.ts',
    '../src/setup.ts',
    '../src/school-selection.ts',
    '../src/auth/app.ts',
    '../src/auth/cookies.ts',
    '../src/auth/launch.ts',
    '../src/auth/oauth.ts',
    '../src/auth/ui.ts',
    '../src/auth/ui-prefs.ts',
  ];
  for (const rel of coreFiles) {
    const source = await readFile(new URL(rel, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /['"](?:canvas|blackboard|moodle)['"]/i, `${rel} must not hardcode built-in platform IDs`);
    assert.doesNotMatch(source, /\bexport\s+const\s+polyu\b/, `${rel} must not hardcode school-specific exports`);
  }
});

test('pure OAuth/token platforms can register cleanly without a cookie login policy, while cookie platforms still require one', () => {
  const { login: _omitted, ...withoutLogin } = example;
  const oauthOnly: PlatformDefinition = {
    ...withoutLogin,
    id: 'classroom',
    label: 'Classroom',
    authModes: ['oauth'],
    oauth: {
      resolveEndpoints: () => ({
        authorizationEndpoint: 'https://accounts.example.edu/o/oauth2/v2/auth',
        tokenEndpoint: 'https://oauth2.example.edu/token',
      }),
      defaultScopes: ['classroom.courses.readonly'],
    },
    environmentPrefixes: ['CLASSROOM_'],
    readTools: ['classroom_list_courses', 'classroom_whoami'],
    aliases: { courses: 'classroom_list_courses' },
    probes: { identity: { tool: 'classroom_whoami' }, courses: { tool: 'classroom_list_courses' } },
  };
  const reg = createRegistry([...platformDefinitions, oauthOnly]);
  assert.equal(reg.byId.get('classroom')?.login, undefined);
  assert.equal(reg.byTool.get('classroom_list_courses')?.id, 'classroom');

  // Default/cookie platform without login policy MUST fail closed
  assert.throws(
    () => createRegistry([...platformDefinitions, { ...withoutLogin, id: 'broken', environmentPrefixes: ['BROKEN_'], readTools: ['broken_me'], aliases: {}, probes: { identity: { tool: 'broken_me' }, courses: { tool: 'broken_me' } } }]),
    /login cookie policy is missing/,
  );
});

test('source, script, and test code files contain zero CJK characters (localized GUI strings live in JSON locale resources)', async () => {
  const cjk = /[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/;
  async function scanDir(dirUrl: URL): Promise<string[]> {
    const hits: string[] = [];
    for (const entry of await readdir(dirUrl, { withFileTypes: true })) {
      if (['node_modules', 'dist', '.git', 'release', 'release-cli'].includes(entry.name)) continue;
      const child = new URL(entry.isDirectory() ? `${entry.name}/` : entry.name, dirUrl);
      if (entry.isDirectory()) {
        hits.push(...await scanDir(child));
      } else if (/\.(?:ts|js|mjs|cjs|cts)$/.test(entry.name)) {
        const content = await readFile(child, 'utf8');
        if (cjk.test(content)) hits.push(child.pathname);
      }
    }
    return hits;
  }
  for (const rootDir of ['../src/', '../scripts/', '../bin/', '../vendor/', '../test/']) {
    const hits = await scanDir(new URL(rootDir, import.meta.url));
    assert.deepEqual(hits, [], `Unexpected CJK characters in code files: ${hits.join(', ')}`);
  }
});
