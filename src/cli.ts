#!/usr/bin/env node
import { Command } from 'commander';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  addProfile,
  attachProfilePlatforms,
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
import { vault } from './vault.js';
import { validateInWorker } from './auth/validate.js';
import { LoginStore } from './auth/preferences.js';
import { exportCalendar, listItems, upsertItems } from './items.js';
import { ask } from './ask.js';
import {
  getPlatform,
  platformAuthModes,
  platformDefinitions,
  platformDownloadTool,
  platformIds,
} from './platforms/registry.js';
import type { CliDownloadRequest } from './platforms/types.js';
import { setup, diagnostics, type SetupClientOption } from './setup.js';
import { connectCodex } from './codex.js';
import { connectClaude, connectCursor, connectGenericMcp } from './clients.js';
import { mcpConfig, managedRoot, installManager, installationKind, PACKAGE_MANAGER_UPGRADE_COMMANDS, upgradeGuidance } from './runtime.js';
import { checkForUpdates, type UpdateInfo } from './updates.js';
import { confirm, interactive } from './terminal.js';
import { searchSchools } from './schools.js';
import { detectSchoolUrl } from './detect.js';
import { listAudit } from './audit.js';

const platformNamesLabel = platformDefinitions.map(p => p.label).join(' / ');
const program = new Command()
  .name('lms')
  .description(`lms-cli · multi-school ${platformNamesLabel} CLI and Agent tools`)
  .version(VERSION)
  .option('-p, --profile <id>', 'School/account profile (defaults to the active profile)')
  .option('--json', 'Explicit machine-readable JSON output (default for structured commands)')
  .addHelpText('after', `
快速上手（任意学校 0→1）：
  1. 交互向导（搜学校或直接粘贴任意课程链接）：  lms setup
  2. 一键用网址识别并配置：                      lms setup --url "https://你的学校网址"
  3. 探测学校平台类型与建议时区：                lms detect "https://你的学校网址"
  4. 接入 AI 客户端：                            lms connect claude | cursor | codex | mcp
  5. 查看近期课程与截止时间：                    lms overview --days 7
  6. 按需开启上传/提交（默认只读）：             lms profiles writes --mode draft --yes
`);
const profileId = () => program.opts().profile as string | undefined;
const out = (value: any) => { process.stdout.write(`${JSON.stringify(value, null, 2)}\n`); if (value?.ok === false) process.exitCode = 1; };
const parse = (value: string) => { try { const data = JSON.parse(value); if (!data || Array.isArray(data) || typeof data !== 'object') throw new Error(); return data as Record<string, unknown>; } catch { throw new LmsError('BAD_INPUT', 'Expected a JSON object.'); } };
const collect = (value: string, prev: string[]) => [...prev, value];
let updateNotice: Promise<UpdateInfo> | undefined;
program.hook('preAction', (_command, action) => {
  // No extra network requests or text in pipes, MCP stdout, --json, help or worker processes.
  if (process.stdout.isTTY && process.stderr.isTTY && !program.opts().json && !action.opts().offline && !['mcp', 'mcp-config', 'update', 'doctor'].includes(action.name())) updateNotice = checkForUpdates({ automatic: true });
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
schoolOptions(program.command('setup').description('一次完成任意学校接入、客户端配置、登录授权与联通检查；可安全重跑')
  .option('--preset <name>', 'School preset, e.g. polyu').option('--id <id>', 'Optional account ID (generated automatically)')
  .option('--school <query>', '搜索学校名称或域名，在终端选择后配置；也用于添加另一所学校')
  .option('--url <anyUrl>', '直接粘贴任意学校主页/课程链接，自动识别平台类型、提取根网址并建议时区')
  .option('--platform <name>', `学校搜索平台：${platformIds.join(' / ')}`)
  .option('--offline', '仅使用本地规则与本地学校预设，不联网探测或查询目录')
  .option('--manual', '直接填写学校平台网址')
  .option('-y, --yes', '确认给定的学校参数和本机配置；不能跳过学校 MFA')
  .option('--no-login', '只配置，不打开学校授权页面或检查私有接口')
  .option('--no-codex', '只使用 CLI，不修改 Codex 接入')
  .option('--client <name>', '要接入的 AI 客户端（可重复）：codex / claude / claude-desktop / cursor / mcp / all / none', collect, [])
  .option('--replace-plugin', '确认替换已安装的同名 lms-cli 插件或冲突 MCP 条目；不删除学校数据'))
  .action(async o => {
    const clientOpt = (o.client as SetupClientOption[]).length ? (o.client as SetupClientOption[]) : undefined;
    const result = await setup({ ...o, client: clientOpt, platform: o.platform ? Platform.parse(o.platform) : undefined, profile: profileId() });
    if (!process.stdout.isTTY || program.opts().json) return out(result);
    const labels: Record<string, string> = {
      runtime: '运行环境',
      school: '学校配置',
      codex: 'Codex 接入',
      claude: 'Claude Code 接入',
      'claude-desktop': 'Claude Desktop 接入',
      cursor: 'Cursor 接入',
      mcp: '通用 MCP 配置',
      connection: '平台连接',
      authorization: '学校授权',
    };
    const total = result.steps.length;
    result.steps.forEach((step, idx) => {
      const detail = step.detail as any;
      const summary = step.step === 'runtime' ? `lms-cli ${detail.version} · ${detail.os}/${detail.arch}`
        : step.step === 'school' ? `${detail.label} (${detail.id}) · ${Object.values(detail.platforms ?? {}).join('、')} · ${detail.timezone}`
        : Array.isArray(detail?.checks) ? `${detail.label} · 身份与课程列表${step.ok ? '检查通过' : '检查未通过'}`
        : detail?.message ?? detail?.note ?? detail?.label ?? (typeof detail === 'string' ? detail : '');
      process.stdout.write(`[${idx + 1}/${total}] ${step.ok ? '✓' : '!'} ${labels[step.step] ?? step.step}: ${summary}\n`);
      if (detail?.hint) process.stdout.write(`      ${detail.hint}\n`);
      for (const check of detail?.checks ?? []) if (!check.ok) {
        process.stdout.write(`      ${check.platform}: ${check.error?.message ?? '连接失败'}\n`);
        if (check.error?.hint) process.stdout.write(`      ${check.error.hint}\n`);
      }
    });
    process.stdout.write(`\n${result.next}\n`); if (!result.ok) process.exitCode = 1;
  });

program.command('detect <url>').description('自动识别任意学校/课程链接所属的 LMS 平台、规范化根网址与建议时区（不发送账号或凭据）')
  .option('--offline', '仅使用离线规则与本地学校预设，不发起公开探测请求')
  .action(async (url, o) => out(await detectSchoolUrl(url, { offline: Boolean(o.offline) })));

const connect = program.command('connect').description('Connect an AI client (Codex, Claude Code, Claude Desktop, Cursor, or generic MCP) without touching school profiles');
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

program.command('update').description('检查新版本；确认后升级托管 CLI，保留学校数据和上一版本')
  .option('--check', '只检查，不下载或安装').option('-y, --yes', '确认安装匹配的新版本')
  .option('--rollback', '回退到保留的上一版本，仍保留学校数据')
  .action(async o => {
    if (o.rollback && o.check) throw new LmsError('BAD_INPUT', '--rollback 和 --check 不能同时使用。');
    const manager = installManager();
    if (o.rollback) {
      if (manager) throw new LmsError('PACKAGE_MANAGER_INSTALL', upgradeGuidance(manager), PACKAGE_MANAGER_UPGRADE_COMMANDS[manager]);
      if (!o.yes && (!interactive() || !await confirm('回退到上一版本？学校配置、凭据和待办不会删除'))) return out({ ok: false, next: '确认后运行 lms update --rollback --yes。' });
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
      const next = !managedRoot() ? '当前是源码/npm 安装。请按开发指南更新，或使用自包含 CLI 安装命令。' : '当前系统缺少匹配安装包或校验和，请查看发布页面。';
      if (o.yes) throw new LmsError('UPDATE_NOT_INSTALLABLE', next, update.releaseUrl);
      return out({ ok: true, ...update, next });
    }
    if (!o.yes && (!interactive() || !await confirm(`从 ${update.current} 更新到 ${update.latest}？将校验下载文件并保留上一版本`))) return out({ ...update, next: '确认后运行 lms update --yes。' });
    const { upgrade } = await import('./upgrade.js'); out(await upgrade(update));
  });
schoolOptions(program.command('init').description('Create a custom school/account profile or use a preset').option('--preset <name>', 'Optional preset; see lms presets').option('--id <id>', 'Custom profile ID (lowercase letters, digits and hyphens)')).action(async o => out(await initProfile(o)));
program.command('presets').description('List bundled and custom school URL presets; a preset is not a compatibility certification').action(async () => out(await listPresets()));
program.command('schools').description('发现学校平台地址，不读取账号、不登录或修改配置')
  .command('search <query>').description('按学校名称或域名搜索官方目录与数据化学校预设')
  .option('--platform <name>', `${platformIds.join(' / ')}`).option('--offline', '仅搜索本地预设')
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
  out(await attachProfilePlatforms(id ?? profileId(), additions, { replace: Boolean(o.replace) }));
});
profilesCommand.command('remove <id>').description('Remove a saved school profile and delete its local encrypted credentials')
  .option('-y, --yes', 'Confirm deleting the profile and its local credentials')
  .action(async (id, o) => {
    if (!o.yes && (!interactive() || !await confirm(`删除账号配置 ${id} 并清除其本机加密凭据？`))) {
      throw new LmsError('CONFIRMATION_REQUIRED', 'Pass --yes to remove a profile and its local credentials.');
    }
    const { removed, active } = await removeProfile(id);
    for (const pl of platforms(removed)) {
      await vault.remove(removed, pl).catch(() => {});
    }
    out({ ok: true, removed: removed.id, active, localCredentialsRemoved: true });
  });
profilesCommand.command('export-preset [id]').description('Export a sanitized school preset JSON (zero credentials) to share with classmates or submit a PR to src/data/schools.json')
  .option('--alias <name>', 'Add searchable alias (repeatable, e.g. Chinese/short name)', collect, [])
  .option('--region <code2>', '2-letter country/region code, e.g. HK, US, UK, CN')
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
      note: '不含任何账号密码、Cookie 或个人隐私。可放进 $LMS_HOME/schools.json 给同学离线使用，或提交 PR 到 src/data/schools.json。',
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
      const prompt = `修改账号 ${targetProfile.id}${platform ? ` (${platform})` : ''} 写权限为 ${mode ?? effectiveWriteMode(targetProfile, platform)}？测验/考试与原始 HTTP 仍保持禁用`;
      if (!interactive() || !await confirm(prompt)) {
        throw new LmsError('CONFIRMATION_REQUIRED', 'Pass --yes to change a profile\'s remote write policy.');
      }
    }
    out(await setProfileWrites(targetProfile.id, { mode, platform, maxUploadBytes }));
  });

const auth = program.command('auth').description('School authorization for the selected profile');
auth.command('login').option('--platform <name>', `${platformIds.join(' or ')}; omit for all`).action(async o => {
  const p = await getProfile(profileId()); const job = startLogin(p, o.platform ? Platform.parse(o.platform) : undefined);
  process.stderr.write(job.background
    ? `正在后台尝试 ${p.label} 的自动重新授权（不弹出窗口）；若缺少自动登录授权、遇到 MFA 或超时将返回 cancelled。\n`
    : `已打开 ${p.label} 的登录窗口，请完成学校登录。完成后会自动继续。\n`);
  const state = await finishLogin(job.id); out({ ok: state === 'finished', state, background: job.background, ...(await authStatus(p)) });
});
auth.command('status').option('--live', 'Validate by a read request, instead of stored metadata only').action(async o => {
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
    if (process.stdin.isTTY) throw new LmsError('BAD_INPUT', 'Provide the token via a pipe from your password manager; do not put it in shell arguments.');
    let value = ''; for await (const c of process.stdin) { value += c; if (value.length > 16384) throw new LmsError('BAD_INPUT', 'Token is too long.'); }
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
    let clientSecret: string | undefined;
    if (o.clientSecretStdin) {
      if (process.stdin.isTTY) throw new LmsError('BAD_INPUT', 'Provide the OAuth client_secret via a pipe on stdin; do not put it in shell arguments.');
      let raw = ''; for await (const c of process.stdin) { raw += c; if (raw.length > 16384) throw new LmsError('BAD_INPUT', 'OAuth client_secret is too long.'); }
      clientSecret = raw.trim() || undefined;
    }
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
          ? `请在浏览器打开以下 HTTPS OAuth 授权地址完成登录：\n${url}\n`
          : `已启动 OAuth 2.0 PKCE 授权，正在打开系统浏览器（回调监听仅限 127.0.0.1）…\n`);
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
    const platform = Platform.parse(o.platform); const p = await getProfile(profileId());
    if (!p[platform]) throw new LmsError('NOT_CONFIGURED', 'That platform is not configured for this profile.');
    const store = new LoginStore();
    if (o.clear) {
      if (!o.yes) throw new LmsError('CONFIRMATION_REQUIRED', 'Pass --yes to remove the locally saved TOTP seed.');
      await store.clearTotp(p, platform); return out({ ok: true, profile: p.id, platform, totpConfigured: false });
    }
    if (!o.stdin || process.stdin.isTTY) throw new LmsError('BAD_INPUT', 'Provide the seed through stdin; do not put it in shell arguments.');
    let value = ''; for await (const c of process.stdin) { value += c; if (value.length > 4096) throw new LmsError('BAD_INPUT', 'TOTP seed is too long.'); }
    await store.setTotp(p, platform, value.trim());
    out({ ok: true, profile: p.id, platform, totpConfigured: true, note: '仅在本机学校登录窗口自动填入验证码；CAPTCHA、推送确认和跨域 MFA 仍需手动完成。' });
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
  .requiredOption('--directory <path>', 'Absolute destination directory')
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
      directory: options.directory,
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

program.command('call <tool>').description('Call an exact, reviewed upstream read tool').option('--args <json>', 'Arguments matching the tool schema', '{}').option('--fresh').action(async (tool, o) => out(await withBackend(profileId(), (b, p) => b.call(p, tool, parse(o.args), o))));

program.command('write <tool>').description('Call an exact, reviewed remote write tool (requires profile opt-in via lms profiles writes)')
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
      if (!handler) throw new LmsError('UNSUPPORTED_PLATFORM', `Submit shortcut is not configured for ${target}; use lms write <tool>.`);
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
  program.command(`${platform} <resource>`).description(`Read ${platform} resources. Aliases: ${Object.keys(aliases).join(', ')}`).option('--course <id>').option('--args <json>', 'Additional exact upstream parameters', '{}').option('--fresh').action(async (resource, o) => {
    const tool = Object.hasOwn(aliases, resource) ? aliases[resource]! : resource;
    if (platformFor(tool) !== platform) throw new LmsError('BAD_INPUT', 'Tool does not belong to this platform.');
    const args = parse(o.args);
    if (o.course) args[course.name] = course.type === 'number' ? Number(o.course) : o.course;
    out(await withBackend(profileId(), (b, p) => b.call(p, tool, args, o)));
  });
}
program.command('overview').description('Bounded evidence for schedules/changes; includes announcements, not only API deadlines').option('--days <n>', 'Look-ahead days', '14').option('--fresh').action(async o => out(await withBackend(profileId(), (b, p) => b.overview(p, Number(o.days), o.fresh))));
program.command('check').description('Live read-only identity/course-list checks; does not certify all features or open login windows').option('--platform <name>', `${platformIds.join(' or ')}; defaults to configured platforms`).action(async o => out(await withBackend(profileId(), (b, p) => b.check(p, o.platform ? Platform.parse(o.platform) : undefined))));
program.command('ask <question>').description('General natural-language query using your signed-in Codex CLI and the LMS MCP server').option('--model <name>', 'Optional Codex model override').action(async (question, o) => { process.stdout.write(await ask(await getProfile(profileId()), question, o.model)); });
program.command('mcp').description('Serve the general LMS capabilities over MCP stdio').action(async () => { const { serve } = await import('./mcp.js'); await serve(); });
program.command('mcp-config').description('Print portable-install MCP configuration; does not modify any client settings').action(() => out(mcpConfig()));

const items = program.command('items').description('Local source-backed tasks; never writes to the LMS');
items.command('list').action(async () => out(await listItems(await getProfile(profileId()))));
items.command('upsert').requiredOption('--file <json>', 'JSON array of source-backed items').action(async o => out(await upsertItems(await getProfile(profileId()), JSON.parse(await readFile(o.file, 'utf8')))));
items.command('export').requiredOption('--out <ics>', 'New output filename (existing files are not overwritten)').action(async o => { const p = await getProfile(profileId()); const result = exportCalendar(p, await listItems(p)); await writeFile(o.out, result.ics, { flag: 'wx', mode: 0o600 }); out({ ok: true, out: o.out, excluded: result.excluded, note: result.note }); });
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
    next: '运行 lms setup 自动完成缺失步骤。',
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
