#!/usr/bin/env node
import { Command } from 'commander';
import { VERSION } from './version.js';
import { publicError } from './errors.js';
import { platformDefinitions } from './platforms/registry.js';
import { checkForUpdates, type UpdateInfo } from './updates.js';
import type { CliContext } from './cli/shared.js';
import { registerSetupCommands } from './cli/setup.js';
import { registerProfileCommands } from './cli/profiles.js';
import { registerAuthCommands } from './cli/auth.js';
import { registerQueryCommands } from './cli/query.js';
import { registerWriteCommands } from './cli/writes.js';
import { registerItemCommands } from './cli/items.js';

const platformNamesLabel = platformDefinitions.map(p => p.label).join(' / ');
const program = new Command()
  .name('lms')
  .description(`lms-cli · multi-school ${platformNamesLabel} CLI and harness-agnostic Agent tools`)
  .version(VERSION)
  .option('-p, --profile <id>', 'School/account profile (defaults to the active profile)')
  .option('--json', 'Explicit machine-readable JSON output (default for structured commands)')
  .option('--compact', 'Output single-line minified JSON (token-efficient for shell-based AI agents)')
  .addHelpText('after', `
Quick Start (any university, 0 -> 1, zero plugin required):
  1. Interactive wizard (search or paste any URL): lms setup
  2. One-command setup from any pasted LMS URL:    lms setup --url "https://your-school-lms-url"
  3. Inspect platform, clean URL & timezone:       lms detect "https://your-school-lms-url"
  4. Cross-platform reads & parallel batching:     lms overview --days 7  |  lms courses  |  lms batch --calls '[...]'
  5. Self-describe for any third-party harness:    lms capabilities --compact  |  lms guide --mode cli
  6. Optional MCP client integration:              lms connect claude | cursor | codex | mcp
  7. Opt in to audited uploads/submissions:        lms profiles writes --mode draft --yes
`);

const ctx: CliContext = {
  program,
  profileId: () => program.opts().profile as string | undefined,
  isStructuredOutput: () => !process.stdout.isTTY || Boolean(program.opts().json) || Boolean(program.opts().compact),
  out: (value: any) => {
    const space = program.opts().compact ? undefined : 2;
    process.stdout.write(`${JSON.stringify(value, null, space)}\n`);
    if (value?.ok === false) process.exitCode = 1;
  },
};

let updateNotice: Promise<UpdateInfo> | undefined;
program.hook('preAction', (_command, action) => {
  // No extra network requests or text in pipes, MCP stdout, --json, --compact, help, or harness commands.
  const quiet = new Set(['mcp', 'mcp-config', 'update', 'doctor', 'guide', 'capabilities', 'status']);
  if (process.stdout.isTTY && process.stderr.isTTY && !program.opts().json && !program.opts().compact && !action.opts().offline && !quiet.has(action.name())) {
    updateNotice = checkForUpdates({ automatic: true });
  }
});

registerSetupCommands(ctx);
registerProfileCommands(ctx);
registerAuthCommands(ctx);
registerQueryCommands(ctx);
registerWriteCommands(ctx);
registerItemCommands(ctx);

// Electron RUN_AS_NODE has a Node-shaped argv; Commander's Electron auto-detection
// would otherwise interpret the script path as the command in packaged validators.
try { await program.parseAsync(process.argv, { from: 'node' }); }
catch (e) { ctx.out({ ok: false, error: publicError(e) }); process.exitCode = 1; }
if (updateNotice) {
  const update = await updateNotice;
  if (update.status === 'available') process.stderr.write(`\n${update.message}\n${update.releaseUrl}\n`);
}
