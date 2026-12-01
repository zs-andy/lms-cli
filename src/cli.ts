#!/usr/bin/env node
import { Command } from 'commander';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  addProfile,
  effectiveMaxUploadBytes,
  effectiveWriteMode,
  exportSchoolPreset,
  getProfile,
  initProfile,
  listPresets,
  loadConfig,
  Platform,
  platforms,
  removeProfile,
  setProfileWrites,
  stateHome,
  useProfile,
  WriteModeSchema,
  type Profile,
} from './config.js';
import { VERSION } from './version.js';
import { withBackend } from './backend.js';
import { publicError, LmsError } from './errors.js';
import { platformFor } from './policy.js';
import { authStatus, startLogin, finishLogin } from './auth/launch.js';
import { runOAuthPkceLogin } from './auth/oauth.js';
import { attachProfileWithVault, vault } from './vault.js';
import { validateInWorker } from './auth/validate.js';
import { LoginStore } from './auth/preferences.js';
import { exportCalendar, listItems, removeItem, setItemStatus, upsertItems } from './items.js';
import { ask } from './ask.js';
import {
  getPlatform,
  platformAuthModes,
  platformDefinitions,
  platformDownloadTool,
  platformIds,
} from './platforms/registry.js';
import type { CliDownloadRequest, ReadCall } from './platforms/types.js';
import { setup, diagnostics, type SetupClientOption } from './setup.js';
import { connectCodex } from './codex.js';
import { connectClaude, connectCursor, connectGenericMcp } from './clients.js';
import { mcpConfig, managedRoot, installManager, installationKind, PACKAGE_MANAGER_UPGRADE_COMMANDS, upgradeGuidance } from './runtime.js';
import { checkForUpdates, type UpdateInfo } from './updates.js';
import { confirm, interactive } from './terminal.js';
import { searchSchools } from './schools.js';
import { detectSchoolUrl } from './detect.js';
import { listAudit } from './audit.js';
import { buildCapabilitiesManifest, generateAgentGuide, UNIVERSAL_QUERY_RESOURCES, type GuideMode } from './guide.js';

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

const profileId = () => program.opts().profile as string | undefined;
const out = (value: any) => {
  const space = program.opts().compact ? undefined : 2;
  process.stdout.write(`${JSON.stringify(value, null, space)}\n`);
  if (value?.ok === false) process.exitCode = 1;
};
const parse = (value: string) => {
  try {
    const data = JSON.parse(value);
    if (!data || Array.isArray(data) || typeof data !== 'object') throw new Error();
    return data as Record<string, unknown>;
  } catch {
    throw new LmsError('BAD_INPUT', 'Expected a JSON object.');
  }
};
const collect = (value: string, prev: string[]) => [...prev, value];

async function readStdinBounded(maxBytes: number, label: string): Promise<string> {
  if (process.stdin.isTTY) throw new LmsError('BAD_INPUT', `Pipe ${label} via stdin; do not pass it interactively.`);
  let value = '';
  for await (const chunk of process.stdin) {
    value += chunk;
    if (Buffer.byteLength(value, 'utf8') > maxBytes) throw new LmsError('BAD_INPUT', `${label} exceeds maximum allowed size.`);
  }
  return value;
}

async function runWithOptionalAutoLogin<T>(
  p: Profile,
  autoLogin: boolean,
  neededPlatforms: Platform[],
  run: () => Promise<T>,
  extractAuthMissing: (result: T) => Platform[],
): Promise<T> {
  let result = await run();
  if (!autoLogin) return result;
  const missing = extractAuthMissing(result).filter(pl => neededPlatforms.includes(pl));
  if (!missing.length) return result;
  process.stderr.write(`Sign-in required for ${p.label} (${missing.join(', ')}); opening authorization window...\n`);
  for (const target of missing.length === platforms(p).length ? [undefined] : missing) {
    const job = startLogin(p, target);
    const state = await finishLogin(job.id);
    if (state !== 'finished') return result;
  }
  return run();
}

function parseCourseArg(raw: string, type: 'number' | 'string', platform: string): number | string {
  if (type !== 'number') return raw;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new LmsError('BAD_INPUT', `--course must be a positive integer for ${platform}.`);
  }
  return n;
}

let updateNotice: Promise<UpdateInfo> | undefined;
program.hook('preAction', (_command, action) => {
  // No extra network requests or text in pipes, MCP stdout, --json, --compact, help, or harness commands.
  const quiet = new Set(['mcp', 'mcp-config', 'update', 'doctor', 'guide', 'capabilities', 'status']);
  if (process.stdout.isTTY && process.stderr.isTTY && !program.opts().json && !program.opts().compact && !action.opts().offline && !quiet.has(action.name())) {
    updateNotice = checkForUpdates({ automatic: true });
  }
});

const schoolOptions = (command: Command) => {
  command.option('--label <name>', 'School/account display name').option('--timezone <zone>', 'School IANA timezone, e.g. Europe/London');
  for (const { id, label, supportsSubpath } of platformDefinitions) {
    command.option(
      `--${id} <origin>`,
      supportsSubpath
        ? `${label} HTTPS origin or deployment subpath (e.g. https://school.edu/${id}), without login/course paths`
        : `${label} HTTPS origin, without a login/course path`,
    );
  }
  return command;
};

schoolOptions(program.command('setup').description('Configure any school, optional AI clients, sign-in, and connectivity checks; safe to re-run')
  .option('--preset <name>', 'School preset, e.g. polyu').option('--id <id>', 'Optional account ID (generated automatically)')
  .option('--school <query>', 'Search by school name or domain; also used to add another school')
  .option('--url <anyUrl>', 'Paste any school homepage/course URL to auto-detect platform, base URL, and timezone')
  .option('--platform <name>', `Filter school search platform: ${platformIds.join(' / ')}`)
  .option('--offline', 'Use local rules and local school presets only (no network probes or directories)')
  .option('--manual', 'Enter school platform URLs manually')
  .option('-y, --yes', 'Confirm given school parameters without prompting (cannot skip school MFA)')
  .option('--no-login', 'Configure locally without opening sign-in or checking private APIs')
  .option('--no-codex', 'Skip Codex integration')
  .option('--client <name>', 'Optional AI client(s) to connect (repeatable): codex / claude / claude-desktop / cursor / mcp / all / none', collect, [])
  .option('--replace-plugin', 'Confirm replacing an existing same-name lms-cli plugin or conflicting MCP entry'))
  .action(async o => {
    const clientOpt = (o.client as SetupClientOption[]).length ? (o.client as SetupClientOption[]) : undefined;
    const result = await setup({ ...o, client: clientOpt, platform: o.platform ? Platform.parse(o.platform) : undefined, profile: profileId() });
    if (!process.stdout.isTTY || program.opts().json || program.opts().compact) return out(result);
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
      const detail = step.detail as any;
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

program.command('detect <url>').description('Detect LMS platform, clean base URL, and suggested timezone from any pasted URL (sends no credentials)')
  .option('--offline', 'Use offline URL rules and local presets only (no public HTTP probes)')
  .action(async (url, o) => out(await detectSchoolUrl(url, { offline: Boolean(o.offline) })));

program.command('guide').description('Emit a live, harness-agnostic Agent instruction guide derived from the platform registry (zero plugin needed)')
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

program.command('capabilities').description('Emit a single-shot machine-readable manifest of profiles, auth state, write modes, platforms, and tools for any agent harness')
  .action(async () => out(await buildCapabilitiesManifest()));

program.command('status').description('One-shot summary of active profile, configured platforms, authorization status, write policy, and local environment')
  .option('--live', 'Run live read-only identity & course checks against configured platforms')
  .action(async o => {
    const cfg = await loadConfig();
    const diag = await diagnostics();
    if (!cfg.profiles.length) {
      const empty = { ok: true, configured: false, activeProfile: null, diagnostics: diag, next: 'Run `lms setup` or `lms setup --url "https://your-school-url"` to connect a school.' };
      if (!process.stdout.isTTY || program.opts().json || program.opts().compact) return out(empty);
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
    if (!process.stdout.isTTY || program.opts().json || program.opts().compact) return out(payload);
    process.stdout.write(`Profile: ${p.label} (${p.id}${cfg.active === p.id ? ', active' : ''}) · ${p.timezone}\n`);
    for (const pl of platforms(p)) {
      const a = auth.platforms.find(x => x.platform === pl);
      const liveRow = live?.checks.find(c => c.platform === pl);
      const liveText = liveRow ? (liveRow.ok ? ' · live OK' : ` · live FAILED (${liveRow.error?.code ?? 'ERROR'})`) : '';
      process.stdout.write(`  - ${pl}: ${p[pl]} · auth=${a?.authorized ? 'authorized' : 'sign-in needed'} · writes=${effectiveWriteMode(p, pl)}${liveText}\n`);
    }
    if (live && !live.ok) process.exitCode = 1;
  });

const connect = program.command('connect').description('Optionally connect an AI client (Codex, Claude Code, Claude Desktop, Cursor, or generic MCP) without touching school profiles');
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

program.command('update').description('Check for updates; upgrade the managed standalone CLI while preserving school data and the previous version')
  .option('--check', 'Check only without downloading or installing').option('-y, --yes', 'Confirm installing the matching release')
  .option('--rollback', 'Roll back to the previous managed version while preserving school data')
  .action(async o => {
    if (o.rollback && o.check) throw new LmsError('BAD_INPUT', '--rollback and --check cannot be used together.');
    const manager = installManager();
    if (o.rollback) {
      if (manager) throw new LmsError('PACKAGE_MANAGER_INSTALL', upgradeGuidance(manager), PACKAGE_MANAGER_UPGRADE_COMMANDS[manager]);
      if (!o.yes && (!interactive() || !await confirm('Roll back to the previous version? School profiles, credentials, and local items are preserved'))) return out({ ok: false, next: 'Run `lms update --rollback --yes` to confirm.' });
      const { rollback } = await import('./upgrade.js'); return out(await rollback());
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
      const next = !managedRoot() ? 'Running from source/npm installation. Upgrade via your source checkout or install the standalone CLI.' : 'No matching standalone archive or checksum for this platform; see the release page.';
      if (o.yes) throw new LmsError('UPDATE_NOT_INSTALLABLE', next, update.releaseUrl);
      return out({ ok: true, ...update, next });
    }
    if (!o.yes && (!interactive() || !await confirm(`Upgrade from ${update.current} to ${update.latest}? Archive checksum will be verified and the previous version kept`))) return out({ ...update, next: 'Run `lms update --yes` to confirm.' });
    const { upgrade } = await import('./upgrade.js'); out(await upgrade(update));
  });

schoolOptions(program.command('init').description('Create a custom school/account profile or use a preset').option('--preset <name>', 'Optional preset; see `lms presets`').option('--id <id>', 'Custom profile ID (lowercase letters, digits and hyphens)')).action(async o => out(await initProfile(o)));
program.command('presets').description('List bundled and custom school URL presets; a preset is not a compatibility certification').action(async () => out(await listPresets()));
program.command('schools').description('Discover school LMS URLs without reading accounts, signing in, or changing config')
  .command('search <query>').description('Search public platform directories and data-driven school presets by name, alias, or domain')
  .option('--platform <name>', `${platformIds.join(' / ')}`).option('--offline', 'Search local presets only')
  .action(async (query, o) => out(await searchSchools(query, { ...o, platform: o.platform ? Platform.parse(o.platform) : undefined })));

const profilesCommand = program.command('profiles').description('Manage school/account configurations; credentials stay isolated');
schoolOptions(profilesCommand.command('add <id>').description('Add a school/account; does not replace an existing profile or change the active profile')).action(async (id, o) => out(await addProfile({ id, ...o })));
profilesCommand.command('list').action(async () => out(await loadConfig()));
profilesCommand.command('use <id>').action(async id => out(await useProfile(id)));
const attachCmd = profilesCommand.command('attach [id]').description('Attach an additional LMS platform URL to an existing school profile')
  .option('--url <anyUrl>', 'Auto-detect platform and clean base URL from any pasted school/course link')
  .option('--offline', 'Use offline rules only when resolving --url')
  .option('--replace', 'Allow updating an already-configured platform URL');
for (const { id, label, supportsSubpath } of platformDefinitions) {
  attachCmd.option(`--${id} <url>`, supportsSubpath ? `${label} HTTPS root or subpath URL` : `${label} HTTPS origin`);
}
attachCmd.action(async (id, o) => {
  const additions: Partial<Record<Platform, string>> = Object.fromEntries(
    platformIds.filter(pid => o[pid] !== undefined).map(pid => [pid, o[pid]]),
  );
  if (o.url) {
    if (Object.keys(additions).length) {
      throw new LmsError('BAD_INPUT', 'Do not mix --url with explicit platform URL flags.');
    }
    const detected = await detectSchoolUrl(o.url, { offline: Boolean(o.offline) });
    if (!detected.platform) {
      throw new LmsError('INPUT_REQUIRED', `Could not automatically identify the LMS platform for ${detected.origin}.`, `Pass an explicit flag (${platformIds.map(pid => `--${pid}`).join(' / ')}) instead.`);
    }
    additions[detected.platform] = detected.baseUrl;
  }
  out(await attachProfileWithVault(id ?? profileId(), additions, { replace: Boolean(o.replace) }));
});
profilesCommand.command('remove <id>').description('Remove a saved school profile and delete its local encrypted credentials and items')
  .option('-y, --yes', 'Confirm deleting the profile and its local credentials')
  .action(async (id, o) => {
    if (!o.yes && (!interactive() || !await confirm(`Delete profile ${id} and remove its local encrypted credentials and items?`))) {
      throw new LmsError('CONFIRMATION_REQUIRED', 'Pass --yes to remove a profile and its local credentials.');
    }
    const { removed, active } = await removeProfile(id);
    await vault.removeProfile(removed).catch(() => {});
    out({ ok: true, removed: removed.id, active, localCredentialsRemoved: true });
  });
profilesCommand.command('export-preset [id]').description('Export a sanitized school preset JSON (zero credentials) to share with classmates or submit a PR to src/data/schools.json')
  .option('--alias <name>', 'Add searchable alias (repeatable, e.g. short name or localized name)', collect, [])
  .option('--region <code2>', '2-letter country/region code, e.g. HK, US, GB, CN')
  .option('--auth-hint <text>', 'Optional SSO/MFA note, e.g. Microsoft Entra ID SSO')
  .option('--reference <url>', 'Optional official school public HTTPS URL')
  .action(async (id, o) => {
    const p = await getProfile(id ?? profileId());
    out({
      ok: true,
      preset: exportSchoolPreset(p, {
        aliases: (o.alias as string[]).length ? (o.alias as string[]) : undefined,
        region: o.region,
        authHint: o.authHint,
        reference: o.reference,
      }),
      note: 'Contains zero passwords, cookies, tokens, or personal data. Place in $LMS_HOME/schools.json for local use or open a PR against src/data/schools.json.',
    });
  });
profilesCommand.command('writes [id]').description('Inspect or configure per-profile remote write permissions (readonly | draft | standard)')
  .option('--mode <mode>', 'Write mode: readonly (default), draft (file staging & drafts), or standard (draft + submit + reply)')
  .option('--platform <name>', `Optional platform-specific override (${platformIds.join(' / ')})`)
  .option('--max-upload-bytes <n>', 'Optional upload size cap in bytes (default 104857600, max 536870912)')
  .option('-y, --yes', 'Confirm changing local write policy')
  .action(async (id, o) => {
    const targetId = id ?? profileId();
    if (o.mode === undefined && o.maxUploadBytes === undefined) {
      const p = await getProfile(targetId);
      return out({
        ok: true,
        profile: p.id,
        writes: p.writes ?? { mode: 'readonly' },
        effective: Object.fromEntries(platforms(p).map(pl => [pl, effectiveWriteMode(p, pl)])),
        maxUploadBytes: effectiveMaxUploadBytes(p),
      });
    }
    const mode = o.mode !== undefined ? WriteModeSchema.parse(o.mode) : undefined;
    const platform = o.platform ? Platform.parse(o.platform) : undefined;
    const maxUploadBytes = o.maxUploadBytes !== undefined ? Number(o.maxUploadBytes) : undefined;
    const targetProfile = await getProfile(targetId);
    if (!o.yes) {
      const prompt = `Set write mode for ${targetProfile.id}${platform ? ` (${platform})` : ''} to ${mode ?? effectiveWriteMode(targetProfile, platform)}? Quizzes/exams and raw HTTP remain disabled`;
      if (!interactive() || !await confirm(prompt)) {
        throw new LmsError('CONFIRMATION_REQUIRED', 'Pass --yes to change a profile\'s remote write policy.');
      }
    }
    out(await setProfileWrites(targetProfile.id, { mode, platform, maxUploadBytes }));
  });

const auth = program.command('auth').description('School authorization for the selected profile');
auth.command('login').option('--platform <name>', `${platformIds.join(' or ')}; omit for all`).action(async o => {
  const p = await getProfile(profileId());
  const job = startLogin(p, o.platform ? Platform.parse(o.platform) : undefined);
  process.stderr.write(job.background
    ? `Attempting background re-authorization for ${p.label} without visible windows; returns cancelled if auto-login consent is missing, MFA is required, or timeout expires.\n`
    : `Opened sign-in window for ${p.label}. Complete school login and MFA to continue.\n`);
  const state = await finishLogin(job.id);
  out({ ok: state === 'finished', state, background: job.background, ...(await authStatus(p)) });
});
auth.command('status').option('--live', 'Validate by a live read request instead of stored metadata only').action(async o => {
  if (!o.live) return out(await authStatus(await getProfile(profileId())));
  const result = await withBackend(profileId(), async (b, p) => Promise.all(platforms(p).map(platform => { const probe = getPlatform(platform).probes.identity; return b.call(p, probe.tool, probe.args, { fresh: true }); })));
  out({ ok: result.every(r => r.ok), results: result.map(({ platform, ok, error, fetchedAt }) => ({ platform, ok, error, fetchedAt })) });
});
const tokenPlatforms = platformDefinitions.filter(def => platformAuthModes(def.id).includes('token')).map(def => def.id);
auth.command('token').description(`Import an institution-permitted API token over stdin only (${tokenPlatforms.join(', ')})`)
  .option('--platform <name>', `${tokenPlatforms.join(' or ')}`, tokenPlatforms[0])
  .requiredOption('--stdin', 'Read token privately from stdin, not CLI arguments')
  .action(async o => {
    const platform = Platform.parse(o.platform);
    if (!platformAuthModes(platform).includes('token')) {
      throw new LmsError('BAD_INPUT', `Token import is not supported for ${platform}. Supported platforms: ${tokenPlatforms.join(', ')}.`);
    }
    const value = await readStdinBounded(16384, 'token');
    out(await validateInWorker(await getProfile(profileId()), platform, { kind: 'token', value: value.trim() }));
  });
const oauthPlatforms = platformDefinitions.filter(def => platformAuthModes(def.id).includes('oauth')).map(def => def.id);
auth.command('oauth').description(`Authorize via OAuth 2.0 PKCE (RFC 7636 + loopback 127.0.0.1 callback) (${oauthPlatforms.join(', ') || 'none'})`)
  .option('--platform <name>', `${oauthPlatforms.join(' or ')}`, oauthPlatforms[0])
  .option('--client-id <id>', 'Registered institutional or native OAuth client_id')
  .option('--client-secret-stdin', 'Read optional confidential client_secret privately from stdin (never CLI args)')
  .option('--scope <scope>', 'Override OAuth scope (repeatable)', collect, [])
  .option('--include-write-scopes', 'Also request platform write scopes (requires profile writes to be opted in first)')
  .option('--no-browser', 'Print the HTTPS authorization URL to stderr instead of opening the system browser')
  .option('--timeout <seconds>', 'Callback wait timeout in seconds (10-900)', '300')
  .action(async o => {
    const platform = Platform.parse(o.platform);
    const p = await getProfile(profileId());
    const clientSecret = o.clientSecretStdin ? (await readStdinBounded(16384, 'OAuth client_secret')).trim() || undefined : undefined;
    const timeoutSec = Number(o.timeout);
    if (!Number.isFinite(timeoutSec) || timeoutSec < 10 || timeoutSec > 900) {
      throw new LmsError('BAD_INPUT', '--timeout must be between 10 and 900 seconds.');
    }
    const result = await runOAuthPkceLogin({
      profile: p,
      platform,
      clientId: o.clientId,
      clientSecret,
      scopes: (o.scope as string[]).length ? (o.scope as string[]) : undefined,
      includeWriteScopes: Boolean(o.includeWriteScopes),
      noBrowser: o.browser === false,
      timeoutMs: Math.round(timeoutSec * 1000),
      onAuthorizationUrl: url => {
        process.stderr.write(o.browser === false
          ? `Open this HTTPS OAuth authorization URL in your browser to sign in:\n${url}\n`
          : 'Started OAuth 2.0 PKCE authorization and opened the system browser (loopback callback bound to 127.0.0.1)...\n');
      },
    });
    out(result);
  });
auth.command('totp').description('Import an institution-provided TOTP seed privately; the seed stays encrypted on this device')
  .requiredOption('--platform <name>', `${platformIds.join(' or ')}`)
  .option('--stdin', 'Read the raw seed or otpauth:// URI from stdin')
  .option('--clear', 'Remove the locally saved TOTP seed')
  .option('--yes', 'Confirm removing the locally saved TOTP seed')
  .action(async o => {
    const platform = Platform.parse(o.platform);
    const p = await getProfile(profileId());
    if (!p[platform]) throw new LmsError('NOT_CONFIGURED', 'That platform is not configured for this profile.');
    const store = new LoginStore();
    if (o.clear) {
      if (!o.yes) throw new LmsError('CONFIRMATION_REQUIRED', 'Pass --yes to remove the locally saved TOTP seed.');
      await store.clearTotp(p, platform);
      return out({ ok: true, profile: p.id, platform, totpConfigured: false });
    }
    if (!o.stdin) throw new LmsError('BAD_INPUT', 'Provide the seed via --stdin; do not pass secrets in shell arguments.');
    const value = await readStdinBounded(4096, 'TOTP seed');
    await store.setTotp(p, platform, value.trim());
    out({ ok: true, profile: p.id, platform, totpConfigured: true, note: 'Used only for automatic verification code fill inside the local school sign-in window; CAPTCHA, push approvals, and cross-origin MFA remain manual.' });
  });
auth.command('logout').requiredOption('--platform <name>', 'Remove authorization for this platform only').requiredOption('--yes', 'Confirm local credential removal; school session is not remotely revoked').action(async o => { const p = await getProfile(profileId()); const platform = Platform.parse(o.platform); await vault.remove(p, platform); out({ ok: true, profile: p.id, platform, locallySignedOut: true, remoteSessionRevoked: false }); });

program.command('tools').description('Discover tools; pass --name to inspect its exact JSON schema')
  .option('--platform <name>').option('--query <text>').option('--name <tool>')
  .option('--include-writes', 'Include reviewed write tools and profile write policy status')
  .action(async o => out(await withBackend(profileId(), (b, p) => b.catalog(p, {
    platform: o.platform ? Platform.parse(o.platform) : undefined,
    query: o.query,
    name: o.name,
    includeWrites: Boolean(o.includeWrites),
  }))));

function pickTargetPlatform(p: Profile, explicit?: string) {
  if (explicit) return Platform.parse(explicit);
  const configured = platforms(p);
  if (configured.length === 1) return configured[0]!;
  throw new LmsError('BAD_INPUT', `Multiple platforms are configured (${configured.join(', ')}); pass --platform <name>.`);
}

function resolveDownloadPlatform(p: Profile, request: CliDownloadRequest, explicit?: string): Platform {
  if (explicit) return Platform.parse(explicit);
  const configuredDownloaders = platforms(p).map(id => getPlatform(id)).filter(def => Boolean(def.download));
  const configuredMatches = configuredDownloaders.filter(def => def.download!.matchesCliInput?.(request));
  if (configuredMatches.length === 1) return configuredMatches[0]!.id as Platform;
  if (configuredMatches.length === 0 && configuredDownloaders.length === 1) return configuredDownloaders[0]!.id as Platform;
  const globalMatches = platformDefinitions.filter(def => def.download?.matchesCliInput?.(request));
  if (globalMatches.length === 1) return globalMatches[0]!.id as Platform;
  throw new LmsError('BAD_INPUT', `Cannot uniquely infer platform for download; pass --platform <${platformIds.join('|')}>.`);
}

const downloadPlatforms = platformDefinitions.filter(def => Boolean(platformDownloadTool(def.id))).map(def => def.id);
program.command('download <idOrUrl>').description(`Save one original file locally without replacing existing files (${downloadPlatforms.join(', ')})`)
  .option('--platform <name>', `${downloadPlatforms.join(' / ')}`)
  .option('--course <courseId>', 'Course ID (when required by the target platform)')
  .option('--source-file <name>', 'Pick one file by filename substring when a content item has several')
  .requiredOption('--directory <path>', 'Destination directory (relative paths are resolved against cwd on CLI)')
  .option('--filename <name>', 'Optional destination filename (no directory separators)')
  .option('--on-conflict <mode>', 'rename or error', 'rename')
  .option('--max-bytes <n>', 'Maximum download bytes (default 536870912, max 1073741824)')
  .option('--args <json>', 'Optional platform-specific extra download arguments', '{}')
  .action(async (idOrUrl, options) => {
    const p = await getProfile(profileId());
    const maxBytes = options.maxBytes !== undefined ? Number(options.maxBytes) : undefined;
    if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 1024 * 1024 * 1024)) {
      throw new LmsError('BAD_INPUT', '--max-bytes must be an integer between 1 and 1073741824.');
    }
    const request: CliDownloadRequest = {
      target: idOrUrl,
      directory: resolve(options.directory),
      course: options.course,
      sourceFile: options.sourceFile,
      filename: options.filename,
      onConflict: options.onConflict,
      maxBytes,
      extraArgs: parse(options.args),
    };
    const target = resolveDownloadPlatform(p, request, options.platform);
    const definition = getPlatform(target);
    if (!definition.download) {
      throw new LmsError('UNSUPPORTED_PLATFORM', `Original file downloads are not supported for ${target}.`);
    }
    if (!p[target]) throw new LmsError('NOT_CONFIGURED', `${target} is not configured in this profile.`);
    const args = definition.download.buildCliArgs(request);
    const status = await authStatus(p);
    if (!status.platforms.find(s => s.platform === target)?.authorized) {
      return out({ ok: false, error: { code: 'AUTH_REQUIRED', message: 'Complete school login, then retry this download.' }, authorization: startLogin(p, target) });
    }
    const result = await withBackend(p.id, b => b.call(p, definition.download!.tool, args));
    if (result.error?.code === 'AUTH_REQUIRED') return out({ ...result, authorization: startLogin(p, target) });
    out(result);
  });

program.command('call <tool>').description('Call an exact, reviewed upstream read tool')
  .option('--args <json>', 'Arguments matching the tool schema', '{}')
  .option('--fresh', 'Bypass the 60-second in-memory cache')
  .option('--auto-login', 'Open the sign-in window and retry automatically on AUTH_REQUIRED')
  .action(async (tool, o) => {
    const parsedArgs = parse(o.args);
    const required = [platformFor(tool)];
    out(await withBackend(profileId(), (b, p) => runWithOptionalAutoLogin(
      p,
      Boolean(o.autoLogin),
      required,
      () => b.call(p, tool, parsedArgs, { fresh: Boolean(o.fresh) }),
      r => (r.error?.code === 'AUTH_REQUIRED' && r.platform ? [r.platform] : []),
    )));
  });

program.command('batch').description('Run 1-8 independent reviewed read calls in a single process (up to 3 concurrently)')
  .option('--calls <json>', 'JSON array of { "tool": "...", "args": {} } calls')
  .option('--file <path>', 'Read JSON array of calls from a local file')
  .option('--stdin', 'Read JSON array of calls from stdin')
  .option('--fresh', 'Bypass the 60-second in-memory cache')
  .option('--auto-login', 'Open the sign-in window and retry automatically on AUTH_REQUIRED')
  .action(async o => {
    const sources = [Boolean(o.calls), Boolean(o.file), Boolean(o.stdin)].filter(Boolean).length;
    if (sources !== 1) throw new LmsError('BAD_INPUT', 'Provide exactly one of --calls <json>, --file <path>, or --stdin.');
    const raw = o.calls ? String(o.calls) : o.file ? await readFile(resolve(o.file), 'utf8') : await readStdinBounded(256 * 1024, 'batch calls');
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { throw new LmsError('BAD_INPUT', 'Expected a JSON array of calls.'); }
    if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 8) {
      throw new LmsError('BAD_INPUT', 'Batch requires a JSON array of 1 to 8 calls.');
    }
    const calls: ReadCall[] = parsed.map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item) || typeof (item as any).tool !== 'string') {
        throw new LmsError('BAD_INPUT', 'Each batch call must be an object with a string "tool" field.');
      }
      const args = (item as any).args;
      if (args !== undefined && (!args || typeof args !== 'object' || Array.isArray(args))) {
        throw new LmsError('BAD_INPUT', 'Call "args" must be a JSON object when provided.');
      }
      return { tool: (item as any).tool, ...(args ? { args } : {}) };
    });
    out(await withBackend(profileId(), (b, p) => runWithOptionalAutoLogin(
      p,
      Boolean(o.autoLogin),
      platforms(p),
      () => b.batch(p, calls, Boolean(o.fresh)),
      res => [...new Set(res.results.filter(r => r.error?.code === 'AUTH_REQUIRED' && r.platform).map(r => r.platform!))],
    )));
  });

async function runUniversalQuery(
  resource: string,
  o: { platform?: string; course?: string; args: string; fresh?: boolean; autoLogin?: boolean },
) {
  const extraArgs = parse(o.args);
  out(await withBackend(profileId(), async (b, p) => {
    const targetPlatforms = o.platform ? [Platform.parse(o.platform)] : platforms(p);
    for (const pl of targetPlatforms) {
      if (!p[pl]) throw new LmsError('NOT_CONFIGURED', `${pl} is not configured in profile ${p.id}.`);
    }
    const calls: Array<{ platform: Platform; call: ReadCall }> = [];
    const unsupported: Array<{ platform: Platform; reason: string }> = [];
    for (const pl of targetPlatforms) {
      const def = getPlatform(pl);
      const tool = Object.hasOwn(def.aliases, resource) ? def.aliases[resource]! : undefined;
      if (!tool) {
        unsupported.push({ platform: pl, reason: `Platform "${pl}" does not declare alias "${resource}" (available: ${Object.keys(def.aliases).join(', ')}).` });
        continue;
      }
      const args = { ...extraArgs };
      if (o.course !== undefined) {
        args[def.courseArgument.name] = parseCourseArg(o.course, def.courseArgument.type, pl);
      }
      calls.push({ platform: pl, call: { tool, args } });
    }
    if (!calls.length) {
      return { ok: false, profile: p.id, resource, results: [], unsupported, error: { code: 'UNSUPPORTED_RESOURCE', message: `None of the selected platforms (${targetPlatforms.join(', ')}) support alias "${resource}".` } };
    }
    const executed = await runWithOptionalAutoLogin(
      p,
      Boolean(o.autoLogin),
      calls.map(c => c.platform),
      () => b.batch(p, calls.map(c => c.call), Boolean(o.fresh)),
      res => [...new Set(res.results.filter(r => r.error?.code === 'AUTH_REQUIRED' && r.platform).map(r => r.platform!))],
    );
    return {
      ok: executed.ok && unsupported.length === 0,
      partial: executed.partial || unsupported.length > 0,
      profile: p.id,
      resource,
      results: executed.results,
      ...(unsupported.length ? { unsupported } : {}),
    };
  }));
}

program.command('query <resource>').description(`Cross-platform read across configured platforms (shortcuts: ${UNIVERSAL_QUERY_RESOURCES.join(', ')})`)
  .option('--platform <name>', `Limit to one platform (${platformIds.join(' / ')})`)
  .option('--course <id>', 'Optional course ID mapped automatically to each platform\'s course argument')
  .option('--args <json>', 'Additional upstream parameters', '{}')
  .option('--fresh', 'Bypass the 60-second in-memory cache')
  .option('--auto-login', 'Open the sign-in window and retry automatically on AUTH_REQUIRED')
  .action(async (resource, o) => runUniversalQuery(resource, o));

for (const resource of UNIVERSAL_QUERY_RESOURCES) {
  program.command(resource, { hidden: true }).description(`Read ${resource} across all configured platforms supporting the "${resource}" alias`)
    .option('--platform <name>', `Limit to one platform (${platformIds.join(' / ')})`)
    .option('--course <id>', 'Optional course ID')
    .option('--args <json>', 'Additional upstream parameters', '{}')
    .option('--fresh', 'Bypass the 60-second in-memory cache')
    .option('--auto-login', 'Open the sign-in window and retry automatically on AUTH_REQUIRED')
    .action(async o => runUniversalQuery(resource, o));
}

program.command('write <tool>').description('Call an exact, reviewed remote write tool (requires profile opt-in via `lms profiles writes`)')
  .option('--args <json>', 'Arguments matching the write tool schema', '{}')
  .option('--dry-run', 'Validate schema, write policy, and local file SHA-256 without modifying the LMS')
  .option('--confirm', 'Explicitly confirm irreversible submission or discussion reply')
  .action(async (tool, o) => out(await withBackend(profileId(), (b, p) => b.write(p, tool, parse(o.args), {
    dryRun: Boolean(o.dryRun),
    confirm: Boolean(o.confirm),
  }))));

program.command('upload <file>').description('Upload a local file via the target platform\'s declared upload action')
  .option('--platform <name>', `${platformIds.join(' / ')}`)
  .option('--course <id>', 'Course ID (when staging for a submission)')
  .option('--assignment <id>', 'Assignment ID (when staging for a submission)')
  .option('--folder <path>', 'Personal folder path when supported')
  .option('--itemid <id>', 'Existing draft area item ID when supported')
  .option('--filename <name>', 'Optional remote filename override')
  .option('--args <json>', 'Optional platform-specific extra upload arguments', '{}')
  .option('--dry-run', 'Validate file size, SHA-256, and policy without uploading')
  .action(async (file, o) => {
    const filePath = resolve(file);
    out(await withBackend(profileId(), async (b, p) => {
      const target = pickTargetPlatform(p, o.platform);
      const handler = getPlatform(target).writeActions?.upload;
      if (!handler) throw new LmsError('UPLOAD_UNSUPPORTED', `File upload shortcut is not available for ${target}.`);
      const resolved = handler({
        filePath,
        course: o.course,
        assignment: o.assignment,
        folder: o.folder,
        itemid: o.itemid,
        filename: o.filename,
        extraArgs: parse(o.args),
      });
      return b.write(p, resolved.tool, resolved.args, { dryRun: Boolean(o.dryRun) });
    }));
  });

program.command('submit').description('Stage a draft or submit an assignment via the target platform\'s declared submit action')
  .option('--platform <name>', `${platformIds.join(' / ')}`)
  .option('--course <id>', 'Course ID (when required by the platform)')
  .requiredOption('--assignment <id>', 'Assignment / grade column ID')
  .option('--file <path>', 'Local file path to upload and attach (repeatable)', collect, [])
  .option('--file-id <id>', 'Pre-uploaded file ID (repeatable)', collect, [])
  .option('--draft-itemid <id>', 'Pre-uploaded draft area item ID')
  .option('--text <text>', 'Text/HTML submission content')
  .option('--text-file <path>', 'Read submission text from a local UTF-8 file')
  .option('--url <url>', 'Submission URL')
  .option('--comment <text>', 'Optional submission comment')
  .option('--draft', 'Save as draft / stage without final submission')
  .option('--allow-resubmit', 'Allow overwriting an existing submission')
  .option('--args <json>', 'Optional platform-specific extra submit arguments', '{}')
  .option('--dry-run', 'Preview and validate without modifying the LMS')
  .option('--confirm', 'Explicitly confirm final submission')
  .action(async o => {
    const bodyText = o.textFile ? await readFile(resolve(o.textFile), 'utf8') : o.text;
    const filePaths = (o.file as string[]).map(f => resolve(f));
    const fileIds = (o.fileId as string[]).map(Number);
    out(await withBackend(profileId(), async (b, p) => {
      const target = pickTargetPlatform(p, o.platform);
      const handler = getPlatform(target).writeActions?.submit;
      if (!handler) throw new LmsError('UNSUPPORTED_PLATFORM', `Submit shortcut is not configured for ${target}; use \`lms write <tool>\`.`);
      const resolved = handler({
        course: o.course,
        assignment: o.assignment,
        filePaths,
        fileIds,
        draftItemId: o.draftItemid,
        text: bodyText,
        url: o.url,
        comment: o.comment,
        draft: Boolean(o.draft),
        allowResubmit: Boolean(o.allowResubmit),
        extraArgs: parse(o.args),
      });
      return b.write(p, resolved.tool, resolved.args, { dryRun: Boolean(o.dryRun), confirm: Boolean(o.confirm) });
    }));
  });

program.command('reply').description('Post a reply to a course discussion via the target platform\'s declared reply action (requires --confirm)')
  .option('--platform <name>', `${platformIds.join(' / ')}`)
  .option('--course <id>', 'Course ID (when required by the platform)')
  .option('--topic <id>', 'Discussion topic ID')
  .option('--entry <id>', 'Optional parent entry ID for nested reply')
  .option('--post <id>', 'Parent forum post ID')
  .option('--subject <text>', 'Reply subject')
  .requiredOption('--message <text>', 'Reply message content')
  .option('--args <json>', 'Optional platform-specific extra reply arguments', '{}')
  .option('--dry-run', 'Validate without posting')
  .option('--confirm', 'Explicitly confirm posting this public course reply')
  .action(async o => {
    out(await withBackend(profileId(), async (b, p) => {
      const target = pickTargetPlatform(p, o.platform);
      const handler = getPlatform(target).writeActions?.reply;
      if (!handler) throw new LmsError('UNSUPPORTED_PLATFORM', `Discussion replies are not supported for ${target}.`);
      const resolved = handler({
        course: o.course,
        topic: o.topic,
        entry: o.entry,
        post: o.post,
        subject: o.subject,
        message: o.message,
        extraArgs: parse(o.args),
      });
      return b.write(p, resolved.tool, resolved.args, { dryRun: Boolean(o.dryRun), confirm: Boolean(o.confirm) });
    }));
  });

program.command('audit').description('Inspect sanitized local write receipts (never stores credentials or message bodies)')
  .command('list').option('--platform <name>', `${platformIds.join(' / ')}`).option('--limit <n>', 'Max entries (1-200)', '50')
  .action(async o => out({
    ok: true,
    entries: await listAudit({
      profile: profileId(),
      platform: o.platform ? Platform.parse(o.platform) : undefined,
      limit: Number(o.limit),
    }),
  }));

for (const platform of platformIds) {
  const { aliases, courseArgument: course } = getPlatform(platform);
  program.command(`${platform} <resource>`).description(`Read ${platform} resources. Aliases: ${Object.keys(aliases).join(', ')}`)
    .option('--course <id>')
    .option('--args <json>', 'Additional exact upstream parameters', '{}')
    .option('--fresh', 'Bypass the 60-second in-memory cache')
    .option('--auto-login', 'Open the sign-in window and retry automatically on AUTH_REQUIRED')
    .action(async (resource, o) => {
      const tool = Object.hasOwn(aliases, resource) ? aliases[resource]! : resource;
      if (platformFor(tool) !== platform) throw new LmsError('BAD_INPUT', 'Tool does not belong to this platform.');
      const args = parse(o.args);
      if (o.course) args[course.name] = parseCourseArg(o.course, course.type, platform);
      out(await withBackend(profileId(), (b, p) => runWithOptionalAutoLogin(
        p,
        Boolean(o.autoLogin),
        [platform],
        () => b.call(p, tool, args, { fresh: Boolean(o.fresh) }),
        r => (r.error?.code === 'AUTH_REQUIRED' && r.platform ? [r.platform] : []),
      )));
    });
}

program.command('overview').description('Bounded evidence for schedules/changes; includes announcements, not only API deadlines')
  .option('--days <n>', 'Look-ahead days', '14')
  .option('--fresh', 'Bypass the 60-second in-memory cache')
  .option('--auto-login', 'Open the sign-in window and retry automatically on AUTH_REQUIRED')
  .action(async o => out(await withBackend(profileId(), (b, p) => runWithOptionalAutoLogin(
    p,
    Boolean(o.autoLogin),
    platforms(p),
    () => b.overview(p, Number(o.days), Boolean(o.fresh)),
    res => [...new Set(res.results.filter(r => r.error?.code === 'AUTH_REQUIRED' && r.platform).map(r => r.platform!))],
  ))));

program.command('check').description('Live read-only identity/course-list checks; does not certify all features or open login windows').option('--platform <name>', `${platformIds.join(' or ')}; defaults to configured platforms`).action(async o => out(await withBackend(profileId(), (b, p) => b.check(p, o.platform ? Platform.parse(o.platform) : undefined))));
program.command('ask <question>').description('General natural-language query using your signed-in Codex CLI and the LMS MCP server').option('--model <name>', 'Optional Codex model override').action(async (question, o) => { process.stdout.write(await ask(await getProfile(profileId()), question, o.model)); });
program.command('mcp').description('Serve the general LMS capabilities over MCP stdio').action(async () => { const { serve } = await import('./mcp.js'); await serve(); });
program.command('mcp-config').description('Print portable-install MCP configuration; does not modify any client settings').action(() => out(mcpConfig()));

const items = program.command('items').description('Local source-backed tasks; never writes to the LMS');
items.command('list').action(async () => out(await listItems(await getProfile(profileId()))));
items.command('upsert').description('Upsert source-backed local items from --file, --json, or --stdin')
  .option('--file <path>', 'JSON file containing an array of source-backed items')
  .option('--json <array>', 'Inline JSON array of source-backed items')
  .option('--stdin', 'Read JSON array of source-backed items from stdin')
  .action(async o => {
    const sources = [Boolean(o.file), Boolean(o.json), Boolean(o.stdin)].filter(Boolean).length;
    if (sources !== 1) throw new LmsError('BAD_INPUT', 'Provide exactly one of --file <path>, --json <array>, or --stdin.');
    const raw = o.file ? await readFile(resolve(o.file), 'utf8') : o.json ? String(o.json) : await readStdinBounded(512 * 1024, 'items JSON');
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { throw new LmsError('BAD_INPUT', 'Expected valid JSON for items.'); }
    out(await upsertItems(await getProfile(profileId()), parsed));
  });
items.command('status <id> <status>').description('Update a local item status (open | done | cancelled)')
  .action(async (id, status) => out(await setItemStatus(await getProfile(profileId()), id, status)));
items.command('remove <id>').description('Remove a local item by ID')
  .action(async id => out({ ok: true, ...(await removeItem(await getProfile(profileId()), id)) }));
items.command('export').requiredOption('--out <ics>', 'New output filename (existing files are not overwritten)').action(async o => {
  const p = await getProfile(profileId());
  const result = exportCalendar(p, await listItems(p));
  try { await writeFile(o.out, result.ics, { flag: 'wx', mode: 0o600 }); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new LmsError('FILE_EXISTS', `Destination file already exists: ${o.out}.`, 'Choose a new filename; existing files are never overwritten.');
    }
    throw err;
  }
  out({ ok: true, out: o.out, excluded: result.excluded, note: result.note });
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

// Electron RUN_AS_NODE has a Node-shaped argv; Commander's Electron auto-detection
// would otherwise interpret the script path as the command in packaged validators.
try { await program.parseAsync(process.argv, { from: 'node' }); }
catch (e) { out({ ok: false, error: publicError(e) }); process.exitCode = 1; }
if (updateNotice) {
  const update = await updateNotice;
  if (update.status === 'available') process.stderr.write(`\n${update.message}\n${update.releaseUrl}\n`);
}
