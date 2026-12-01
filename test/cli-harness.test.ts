import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { addProfile } from '../src/config.js';
import { listItems, removeItem, setItemStatus, upsertItems } from '../src/items.js';
import { Vault } from '../src/vault.js';

test('CLI-first harness features: guide, capabilities, status, compact JSON, batch, universal queries, and plugin-free setup', async t => {
  const home = await mkdtemp(join(tmpdir(), 'lms-cli-harness-'));
  const prevHome = process.env.LMS_HOME;
  process.env.LMS_HOME = home;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.LMS_HOME;
    else process.env.LMS_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
  });

  const cli = fileURLToPath(new URL('../bin/lms.js', import.meta.url));
  const run = (args: string[], input?: string) => spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8',
    input,
    env: { ...process.env, LMS_HOME: home, LMS_UPDATE_CHECK: '0', PATH: '' },
    timeout: 20_000,
  });

  // 1. Non-interactive setup works with ZERO Codex/plugin installed and without passing --no-codex or --client none
  const setupRes = run(['setup', '--url', 'https://canvas.harness.ac.uk/courses/101', '--offline', '--yes', '--no-login']);
  assert.equal(setupRes.status, 0, setupRes.stdout + setupRes.stderr);
  const setupJson = JSON.parse(setupRes.stdout);
  assert.equal(setupJson.ok, true);
  assert.equal(setupJson.profile, 'canvas-harness-ac-uk');

  // Attach Moodle subpath so the profile is multi-platform
  const attachRes = run(['profiles', 'attach', '--url', 'https://elearn.harness.ac.uk/moodle/my/', '--offline']);
  assert.equal(attachRes.status, 0, attachRes.stdout + attachRes.stderr);

  // 2. Single-shot `lms capabilities --compact` outputs single-line minified JSON manifest
  const capRes = run(['--compact', 'capabilities']);
  assert.equal(capRes.status, 0, capRes.stdout + capRes.stderr);
  assert.equal(capRes.stdout.trim().includes('\n'), false, '--compact must emit single-line JSON');
  const cap = JSON.parse(capRes.stdout);
  assert.equal(cap.ok, true);
  assert.equal(cap.harnessAgnostic, true);
  assert.equal(cap.activeProfile, 'canvas-harness-ac-uk');
  assert.equal(cap.profiles[0].writes.mode, 'readonly');
  assert(cap.platforms.some((p: any) => p.id === 'canvas'));
  assert(cap.platforms.some((p: any) => p.id === 'blackboard'));
  assert(cap.platforms.some((p: any) => p.id === 'moodle'));

  // 3. `lms status` reports active profile, platforms, auth & write policy
  const statusRes = run(['status']);
  assert.equal(statusRes.status, 0, statusRes.stdout + statusRes.stderr);
  const statusJson = JSON.parse(statusRes.stdout);
  assert.equal(statusJson.configured, true);
  assert.equal(statusJson.profile.id, 'canvas-harness-ac-uk');
  assert.equal(statusJson.profile.writeModes.canvas, 'readonly');
  assert.equal(statusJson.profile.writeModes.moodle, 'readonly');

  // 4. `lms guide --mode cli` emits live harness-agnostic instructions and supports --out without overwriting
  const guideRes = run(['guide', '--mode', 'cli']);
  assert.equal(guideRes.status, 0, guideRes.stdout + guideRes.stderr);
  assert.match(guideRes.stdout, /CLI-First Workflow/);
  assert.match(guideRes.stdout, /lms capabilities --compact/);
  assert.doesNotMatch(guideRes.stdout, /Generic Stdio MCP Mode/);

  const guideFile = join(home, 'AGENTS.md');
  const guideOut = run(['guide', '--mode', 'full', '--out', guideFile]);
  assert.equal(guideOut.status, 0, guideOut.stdout + guideOut.stderr);
  assert.match(await readFile(guideFile, 'utf8'), /Generic Stdio MCP Mode/);
  const overwriteBlocked = run(['guide', '--mode', 'cli', '--out', guideFile]);
  assert.notEqual(overwriteBlocked.status, 0, 'Must refuse overwriting existing file without --force');
  assert.equal(JSON.parse(overwriteBlocked.stdout).error.code, 'FILE_EXISTS');

  // 4b. Non-numeric --course on numeric-course platforms fails cleanly with BAD_INPUT (never NaN)
  const badCourse = run(['courses', '--platform', 'canvas', '--course', 'not-a-number']);
  assert.equal(badCourse.status, 1);
  assert.equal(JSON.parse(badCourse.stdout).error.code, 'BAD_INPUT');

  // 5. `lms batch` accepts --calls and --stdin and isolates partial failures cleanly
  const batchRes = run(['batch', '--calls', JSON.stringify([{ tool: 'canvas_list_courses' }, { tool: 'canvas_submit_assignment' }])]);
  assert.equal(batchRes.status, 1); // partial failure sets exit code 1 while returning full structured JSON
  const batchJson = JSON.parse(batchRes.stdout);
  assert.equal(batchJson.results.length, 2);
  assert.equal(batchJson.results[0].error.code, 'AUTH_REQUIRED');
  assert.equal(batchJson.results[1].error.code, 'TOOL_NOT_ALLOWED');

  const stdinBatch = run(['batch', '--stdin'], JSON.stringify([{ tool: 'moodle_list_courses' }]));
  assert.equal(JSON.parse(stdinBatch.stdout).results[0].error.code, 'AUTH_REQUIRED');

  // 6. Universal cross-platform `lms courses` fans out across Canvas + Moodle; `lms todo` reports Moodle unsupported explicitly
  const coursesRes = run(['courses', '--compact']);
  const coursesJson = JSON.parse(coursesRes.stdout);
  assert.equal(coursesJson.resource, 'courses');
  assert.equal(coursesJson.results.length, 2);
  assert.deepEqual(coursesJson.results.map((r: any) => r.platform).sort(), ['canvas', 'moodle']);

  const todoRes = run(['todo', '--compact']);
  const todoJson = JSON.parse(todoRes.stdout);
  assert.equal(todoJson.resource, 'todo');
  assert.equal(todoJson.results.length, 1);
  assert.equal(todoJson.results[0].platform, 'canvas');
  assert.equal(todoJson.unsupported.length, 1);
  assert.equal(todoJson.unsupported[0].platform, 'moodle');

  // 7. Unknown alias fails cleanly via `lms query`
  const badQuery = run(['query', 'nonexistent_resource']);
  assert.equal(badQuery.status, 1);
  assert.equal(JSON.parse(badQuery.stdout).error.code, 'UNSUPPORTED_RESOURCE');
});

test('local items helpers support status transitions and removal cleanly', async t => {
  const home = await mkdtemp(join(tmpdir(), 'lms-items-ops-'));
  const prevHome = process.env.LMS_HOME;
  process.env.LMS_HOME = home;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.LMS_HOME;
    else process.env.LMS_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
  });

  let key: Buffer | null = null;
  const memVault = new Vault({ get: async () => key, set: async k => { key = k; } });
  const p = await addProfile({ id: 'items-uni', label: 'Items Uni', timezone: 'UTC', canvas: 'https://canvas.items.edu' });

  await upsertItems(p, [{
    id: 'task-1',
    title: 'Submit Essay',
    kind: 'assignment',
    due: '2026-12-15T12:00:00Z',
    sources: [{ url: 'https://canvas.items.edu/courses/1', quote: 'Essay due Dec 15' }],
  }], memVault);

  const updated = await setItemStatus(p, 'task-1', 'done', memVault);
  assert.equal(updated.status, 'done');
  assert.equal((await listItems(p, memVault))[0]?.status, 'done');

  const removed = await removeItem(p, 'task-1', memVault);
  assert.equal(removed.removed, 'task-1');
  assert.equal(removed.remaining, 0);
  assert.equal((await listItems(p, memVault)).length, 0);
});
