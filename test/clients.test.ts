import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  connectClaude,
  connectCursor,
  connectGenericMcp,
  upsertMcpJsonConfig,
} from '../src/clients.js';
import { LmsError } from '../src/errors.js';

test('connectClaude and connectCursor preserve unrelated servers, stay idempotent, and guard conflicts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lms-clients-'));
  const prevHome = process.env.LMS_HOME;
  process.env.LMS_HOME = join(dir, 'state');
  t.after(async () => {
    if (prevHome === undefined) delete process.env.LMS_HOME;
    else process.env.LMS_HOME = prevHome;
    await rm(dir, { recursive: true, force: true });
  });

  const claudeConfig = join(dir, 'claude.json');
  await writeFile(claudeConfig, JSON.stringify({
    theme: 'dark',
    mcpServers: { existing: { command: 'npx', args: ['other-mcp'] } },
  }, null, 2));

  const first = await connectClaude({ configPath: claudeConfig });
  assert.equal(first.ok, true);
  assert.equal(first.updated, true);
  assert.equal(first.alreadyConfigured, false);
  assert.ok(first.pluginDir);

  const written = JSON.parse(await readFile(claudeConfig, 'utf8'));
  assert.equal(written.theme, 'dark');
  assert.deepEqual(written.mcpServers.existing, { command: 'npx', args: ['other-mcp'] });
  assert.equal(written.mcpServers.lms.env.LMS_HOME, join(dir, 'state'));

  // Re-running is an idempotent no-op
  const repeat = await connectClaude({ configPath: claudeConfig });
  assert.equal(repeat.updated, false);
  assert.equal(repeat.alreadyConfigured, true);

  // Conflicting entry refuses without replacePlugin
  const cursorConfig = join(dir, 'cursor', 'mcp.json');
  await writeFile(claudeConfig, JSON.stringify({
    mcpServers: { lms: { command: '/usr/local/bin/custom-lms', args: ['mcp'] }, keep: { command: 'echo', args: [] } },
  }));
  await assert.rejects(connectClaude({ configPath: claudeConfig }), (e: LmsError) => e.code === 'CLIENT_CONFIG_CONFLICT');
  const replaced = await connectClaude({ configPath: claudeConfig, replacePlugin: true });
  assert.equal(replaced.updated, true);
  assert.ok(JSON.parse(await readFile(claudeConfig, 'utf8')).mcpServers.keep);

  // Cursor creates missing parent dir cleanly
  const cursorRes = await connectCursor({ configPath: cursorConfig });
  assert.equal(cursorRes.ok, true);
  assert.equal(cursorRes.client, 'cursor');
  assert.ok(JSON.parse(await readFile(cursorConfig, 'utf8')).mcpServers.lms);

  // Corrupt JSON refuses without overwriting
  const corrupt = join(dir, 'corrupt.json');
  await writeFile(corrupt, '{not-valid-json');
  await assert.rejects(upsertMcpJsonConfig(corrupt), (e: LmsError) => e.code === 'CLIENT_CONFIG_INVALID');
  assert.equal(await readFile(corrupt, 'utf8'), '{not-valid-json');

  // Generic MCP supports both stdout preview and --out merge
  const preview = await connectGenericMcp();
  assert.ok('config' in preview && preview.config.mcpServers.lms);
  const genericOut = join(dir, 'windsurf.json');
  const merged = await connectGenericMcp({ out: genericOut });
  assert.equal(merged.ok, true);
  assert.ok(JSON.parse(await readFile(genericOut, 'utf8')).mcpServers.lms);
});

test('CLI connect and setup --client wire Claude Code and Cursor end-to-end without touching school data', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lms-clients-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const claudeCfg = join(dir, 'claude.json');
  const cursorCfg = join(dir, 'cursor.json');
  const cli = fileURLToPath(new URL('../bin/lms.js', import.meta.url));
  const env = {
    ...process.env,
    LMS_HOME: join(dir, 'state'),
    LMS_CLAUDE_CONFIG: claudeCfg,
    LMS_CURSOR_CONFIG: cursorCfg,
    LMS_UPDATE_CHECK: '0',
  };

  const setupRes = spawnSync(
    process.execPath,
    [cli, 'setup', '--preset', 'polyu', '--yes', '--no-login', '--client', 'claude', '--client', 'cursor'],
    { env, encoding: 'utf8', timeout: 20_000 },
  );
  assert.equal(setupRes.status, 0, setupRes.stdout + setupRes.stderr);
  const parsed = JSON.parse(setupRes.stdout);
  assert.equal(parsed.ok, true);
  assert(parsed.steps.some((s: any) => s.step === 'claude' && s.ok));
  assert(parsed.steps.some((s: any) => s.step === 'cursor' && s.ok));
  assert.ok(JSON.parse(await readFile(claudeCfg, 'utf8')).mcpServers.lms);
  assert.ok(JSON.parse(await readFile(cursorCfg, 'utf8')).mcpServers.lms);

  const connectMcp = spawnSync(process.execPath, [cli, 'connect', 'mcp'], { env, encoding: 'utf8', timeout: 10_000 });
  assert.equal(connectMcp.status, 0, connectMcp.stderr);
  assert.ok(JSON.parse(connectMcp.stdout).config.mcpServers.lms);
});
