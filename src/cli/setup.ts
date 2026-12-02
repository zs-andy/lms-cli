import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  effectiveWriteMode,
  getProfile,
  loadConfig,
  Platform,
  platforms,
  stateHome,
} from '../config.js';
import { VERSION } from '../version.js';
import { withBackend } from '../backend.js';
import { LmsError } from '../errors.js';
import { authStatus } from '../auth/launch.js';
import { platformIds } from '../platforms/registry.js';
import { diagnostics, setup, type SetupClientOption } from '../setup.js';
import { connectCodex } from '../codex.js';
import { connectClaude, connectCursor, connectGenericMcp } from '../clients.js';
import {
  installationKind,
  installManager,
  managedRoot,
  PACKAGE_MANAGER_UPGRADE_COMMANDS,
  upgradeGuidance,
} from '../runtime.js';
import { checkForUpdates } from '../updates.js';
import { confirm, interactive } from '../terminal.js';
import { detectSchoolUrl } from '../detect.js';
import { buildCapabilitiesManifest, generateAgentGuide, type GuideMode } from '../guide.js';
import { collect, schoolOptions, type CliContext } from './shared.js';

export function registerSetupCommands(ctx: CliContext) {
  const { program, profileId, isStructuredOutput, out } = ctx;

  schoolOptions(
    program.command('setup')
      .description('Configure any school, optional AI clients, sign-in, and connectivity checks; safe to re-run')
      .option('--preset <name>', 'School preset from bundled or local school catalog (see `lms presets`)')
      .option('--id <id>', 'Optional account ID (generated automatically)')
      .option('--school <query>', 'Search by school name or domain; also used to add another school')
      .option('--url <anyUrl>', 'Paste any school homepage/course URL to auto-detect platform, base URL, and timezone')
      .option('--platform <name>', `Filter school search platform: ${platformIds.join(' / ')}`)
      .option('--offline', 'Use local rules and local school presets only (no network probes or directories)')
      .option('--manual', 'Enter school platform URLs manually')
      .option('-y, --yes', 'Confirm given school parameters without prompting (cannot skip school MFA)')
      .option('--no-login', 'Configure locally without opening sign-in or checking private APIs')
      .option('--no-codex', 'Skip Codex integration')
      .option('--client <name>', 'Optional AI client(s) to connect (repeatable): codex / claude / claude-desktop / cursor / mcp / all / none', collect, [])
      .option('--replace-plugin', 'Confirm replacing an existing same-name lms-cli plugin or conflicting MCP entry'),
  ).action(async o => {
    const clientOpt = (o.client as SetupClientOption[]).length ? (o.client as SetupClientOption[]) : undefined;
    const result = await setup({ ...o, client: clientOpt, platform: o.platform ? Platform.parse(o.platform) : undefined, profile: profileId() });
    if (isStructuredOutput()) return out(result);
    const labels: Record<string, string> = {
      runtime: 'Runtime',
      school: 'School Profile',
      codex: 'Codex',
      claude: 'Claude Code',
      'claude-desktop': 'Claude Desktop',
      cursor: 'Cursor',
      mcp: 'Generic MCP',
      connection: 'Connectivity',
      authorization: 'Authorization',
    };
    const total = result.steps.length;
    result.steps.forEach((step, idx) => {
      const detail = step.detail as Record<string, any>;
      const summary = step.step === 'runtime' ? `lms-cli ${detail.version} (${detail.os}/${detail.arch})`
        : step.step === 'school' ? `${detail.label} (${detail.id}) · ${Object.values(detail.platforms ?? {}).join(', ')} · ${detail.timezone}`
        : Array.isArray(detail?.checks) ? `${detail.label} · identity & course check ${step.ok ? 'passed' : 'failed'}`
        : detail?.message ?? detail?.note ?? detail?.label ?? (typeof detail === 'string' ? detail : '');
      process.stdout.write(`[${idx + 1}/${total}] ${step.ok ? 'OK' : '!!'} ${labels[step.step] ?? step.step}: ${summary}\n`);
      if (detail?.hint) process.stdout.write(`      ${detail.hint}\n`);
      for (const check of detail?.checks ?? []) if (!check.ok) {
        process.stdout.write(`      ${check.platform}: ${check.error?.message ?? 'Check failed'}\n`);
        if (check.error?.hint) process.stdout.write(`      ${check.error.hint}\n`);
      }
    });
    process.stdout.write(`\n${result.next}\n`);
    if (!result.ok) process.exitCode = 1;
  });

  program.command('detect <url>')
    .description('Detect LMS platform, clean base URL, and suggested timezone from any pasted URL (sends no credentials)')
    .option('--offline', 'Use offline URL rules and local presets only (no public HTTP probes)')
    .action(async (url, o) => out(await detectSchoolUrl(url, { offline: Boolean(o.offline) })));

  program.command('guide')
    .description('Emit a live, harness-agnostic Agent instruction guide derived from the platform registry (zero plugin needed)')
    .option('--mode <mode>', 'Target mode: cli (shell-only harnesses), mcp (MCP hosts), or full (both)', 'full')
    .option('--format <fmt>', 'Output format: md or json', 'md')
    .option('--out <path>', 'Write guide to a file (e.g. AGENTS.md or CLAUDE.md) instead of stdout')
    .option('--force', 'Overwrite an existing file when used with --out')
    .action(async o => {
      const mode = String(o.mode).toLowerCase();
      if (mode !== 'cli' && mode !== 'mcp' && mode !== 'full') {
        throw new LmsError('BAD_INPUT', '--mode must be cli, mcp, or full.');
      }
      const fmt = String(o.format).toLowerCase();
      if (fmt !== 'md' && fmt !== 'json') {
        throw new LmsError('BAD_INPUT', '--format must be md or json.');
      }
      const markdown = generateAgentGuide(mode as GuideMode);
      if (o.out) {
        const dest = resolve(o.out);
        try {
          await writeFile(dest, markdown, { flag: o.force ? 'w' : 'wx', mode: 0o644 });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
            throw new LmsError('FILE_EXISTS', `File already exists at ${dest}.`, 'Pass --force to overwrite it, or choose another path.');
          }
          throw err;
        }
        return out({ ok: true, path: dest, mode, bytes: Buffer.byteLength(markdown, 'utf8') });
      }
      if (fmt === 'json' || program.opts().json || program.opts().compact) {
        return out({ ok: true, version: VERSION, mode, markdown });
      }
      process.stdout.write(markdown);
    });

  program.command('capabilities')
    .description('Emit a single-shot machine-readable manifest of profiles, auth state, write modes, platforms, and tools for any agent harness')
    .action(async () => out(await buildCapabilitiesManifest()));

  program.command('status')
    .description('One-shot summary of active profile, configured platforms, authorization status, write policy, and local environment')
    .option('--live', 'Run live read-only identity & course checks against configured platforms')
    .action(async o => {
      const cfg = await loadConfig();
      const diag = await diagnostics();
      if (!cfg.profiles.length) {
        const empty = { ok: true, configured: false, activeProfile: null, diagnostics: diag, next: 'Run `lms setup` or `lms setup --url "https://your-school-url"` to connect a school.' };
        if (isStructuredOutput()) return out(empty);
        process.stdout.write(`lms-cli ${diag.version} (${diag.os}/${diag.arch})\nNo school configured yet. Run: lms setup --url "https://your-school-lms-url"\n`);
        return;
      }
      const p = await getProfile(profileId());
      const auth = await authStatus(p);
      const live = o.live ? await withBackend(p.id, (b, profile) => b.check(profile)) : undefined;
      const payload = {
        ok: live ? live.ok : true,
        configured: true,
        profile: {
          id: p.id,
          label: p.label,
          timezone: p.timezone,
          active: cfg.active === p.id,
          platforms: Object.fromEntries(platforms(p).map(pl => [pl, p[pl]])),
          writeModes: Object.fromEntries(platforms(p).map(pl => [pl, effectiveWriteMode(p, pl)])),
        },
        totalProfiles: cfg.profiles.length,
        auth: auth.platforms,
        ...(live ? { liveCheck: live } : {}),
        detectedClients: diag.detectedClients,
      };
      if (isStructuredOutput()) return out(payload);
      process.stdout.write(`Profile: ${p.label} (${p.id}${cfg.active === p.id ? ', active' : ''}) · ${p.timezone}\n`);
      for (const pl of platforms(p)) {
        const a = auth.platforms.find(x => x.platform === pl);
        const liveRow = live?.checks.find(c => c.platform === pl);
        const liveText = liveRow ? (liveRow.ok ? ' · live OK' : ` · live FAILED (${liveRow.error?.code ?? 'ERROR'})`) : '';
        process.stdout.write(`  - ${pl}: ${p[pl]} · auth=${a?.authorized ? 'authorized' : 'sign-in needed'} · writes=${effectiveWriteMode(p, pl)}${liveText}\n`);
      }
      if (live && !live.ok) process.exitCode = 1;
    });

  const connect = program.command('connect')
    .description('Optionally connect an AI client (Codex, Claude Code, Claude Desktop, Cursor, or generic MCP) without touching school profiles');
  connect.command('codex').description('Install/update the local Codex plugin marketplace')
    .option('-y, --yes', 'Confirm local Codex integration')
    .option('--replace-plugin', 'Replace explicitly identified old lms-cli plugins')
    .action(async o => out(await connectCodex(o)));
  connect.command('claude').description('Configure Claude Code (or Claude Desktop with --desktop) MCP server safely')
    .option('--desktop', 'Write to Claude Desktop claude_desktop_config.json instead of Claude Code ~/.claude.json')
    .option('--config <path>', 'Custom absolute JSON config path')
    .option('--replace-plugin', 'Overwrite an existing conflicting "lms" MCP entry while preserving other servers')
    .action(async o => out(await connectClaude({ desktop: Boolean(o.desktop), configPath: o.config, replacePlugin: Boolean(o.replacePlugin) })));
  connect.command('cursor').description('Configure Cursor (~/.cursor/mcp.json) MCP server safely')
    .option('--config <path>', 'Custom absolute JSON config path (e.g. project .cursor/mcp.json)')
    .option('--replace-plugin', 'Overwrite an existing conflicting "lms" MCP entry while preserving other servers')
    .action(async o => out(await connectCursor({ configPath: o.config, replacePlugin: Boolean(o.replacePlugin) })));
  connect.command('mcp').description('Print or merge standard MCP configuration JSON for any MCP client (Windsurf, Zed, OpenCode, VS Code, etc.)')
    .option('--out <path>', 'Optional JSON file path to safely merge mcpServers.lms into')
    .option('--replace-plugin', 'Overwrite an existing conflicting "lms" MCP entry while preserving other servers')
    .action(async o => out(await connectGenericMcp({ out: o.out, replacePlugin: Boolean(o.replacePlugin) })));

  program.command('update')
    .description('Check for updates; upgrade the managed standalone CLI while preserving school data and the previous version')
    .option('--check', 'Check only without downloading or installing')
    .option('-y, --yes', 'Confirm installing the matching release')
    .option('--rollback', 'Roll back to the previous managed version while preserving school data')
    .action(async o => {
      if (o.rollback && o.check) throw new LmsError('BAD_INPUT', '--rollback and --check cannot be used together.');
      const manager = installManager();
      if (o.rollback) {
        if (manager) throw new LmsError('PACKAGE_MANAGER_INSTALL', upgradeGuidance(manager), PACKAGE_MANAGER_UPGRADE_COMMANDS[manager]);
        if (!o.yes && (!interactive() || !await confirm('Roll back to the previous version? School profiles, credentials, and local items are preserved'))) {
          return out({ ok: false, next: 'Run `lms update --rollback --yes` to confirm.' });
        }
        const { rollback } = await import('../upgrade.js');
        return out(await rollback());
      }
      const update = await checkForUpdates();
      if (o.check || update.status !== 'available') {
        return out({
          ok: update.status !== 'unavailable',
          ...update,
          installation: installationKind(),
          ...(manager ? { upgradeCommand: PACKAGE_MANAGER_UPGRADE_COMMANDS[manager] } : {}),
        });
      }
      if (manager) {
        const next = upgradeGuidance(manager);
        if (o.yes) throw new LmsError('PACKAGE_MANAGER_INSTALL', next, PACKAGE_MANAGER_UPGRADE_COMMANDS[manager]);
        return out({ ok: true, ...update, installation: manager, upgradeCommand: PACKAGE_MANAGER_UPGRADE_COMMANDS[manager], next });
      }
      if (!managedRoot() || !update.asset || !update.checksumUrl) {
        const next = !managedRoot()
          ? 'Running from source/npm installation. Upgrade via your source checkout or install the standalone CLI.'
          : 'No matching standalone archive or checksum for this platform; see the release page.';
        if (o.yes) throw new LmsError('UPDATE_NOT_INSTALLABLE', next, update.releaseUrl);
        return out({ ok: true, ...update, next });
      }
      if (!o.yes && (!interactive() || !await confirm(`Upgrade from ${update.current} to ${update.latest}? Archive checksum will be verified and the previous version kept`))) {
        return out({ ...update, next: 'Run `lms update --yes` to confirm.' });
      }
      const { upgrade } = await import('../upgrade.js');
      out(await upgrade(update));
    });

  program.command('doctor').description('Local diagnostics, without reading or printing credentials').action(async () => {
    const manager = installManager();
    const cfg = await loadConfig();
    const writeEnabledProfiles = cfg.profiles
      .filter(p => platforms(p).some(pl => effectiveWriteMode(p, pl) !== 'readonly'))
      .map(p => ({ id: p.id, effective: Object.fromEntries(platforms(p).map(pl => [pl, effectiveWriteMode(p, pl)])) }));
    out({
      ...(await diagnostics()),
      stateHome: stateHome(),
      installation: installationKind(),
      ...(manager ? { upgradeCommand: PACKAGE_MANAGER_UPGRADE_COMMANDS[manager] } : {}),
      platforms: platformIds,
      profiles: cfg.profiles.map(p => p.id),
      defaultReadOnly: true,
      readOnly: writeEnabledProfiles.length === 0,
      writeEnabledProfiles,
      next: 'Run `lms setup` to connect a school, or `lms guide --mode cli` for third-party agent harness usage.',
      note: 'Module loading is not an OS keychain or school login test. setup/check probe identity/course lists only; other features need separate acceptance.',
    });
  });
}
