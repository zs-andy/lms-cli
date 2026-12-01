#!/usr/bin/env node
import { Command } from 'commander';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  addProfile,
  effectiveMaxUploadBytes,
  effectiveWriteMode,
  getProfile,
  initProfile,
  listPresets,
  loadConfig,
  Platform,
  platforms,
  setProfileWrites,
  stateHome,
  useProfile,
  WriteModeSchema,
} from './config.js';
import { VERSION } from './version.js';
import { withBackend } from './backend.js';
import { publicError, LmsError } from './errors.js';
import { platformFor } from './policy.js';
import { authStatus, startLogin, finishLogin } from './auth/launch.js';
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
import { setup, diagnostics } from './setup.js';
import { connectCodex } from './codex.js';
import { mcpConfig, managedRoot, installManager, installationKind, PACKAGE_MANAGER_UPGRADE_COMMANDS, upgradeGuidance } from './runtime.js';
import { checkForUpdates, type UpdateInfo } from './updates.js';
import { confirm, interactive } from './terminal.js';
import { searchSchools } from './schools.js';
import { listAudit } from './audit.js';

const program = new Command().name('lms').description('lms-cli · multi-school Canvas / Blackboard / Moodle CLI and Agent tools').version(VERSION).option('-p, --profile <id>', 'School/account profile (defaults to the active profile)').option('--json', 'Explicit machine-readable JSON output (default for structured commands)');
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
schoolOptions(program.command('setup').description('一次完成终端配置、Codex 接入、必要授权和连接检查；可安全重跑')
  .option('--preset <name>', 'School preset, e.g. polyu').option('--id <id>', 'Optional account ID (generated automatically)')
  .option('--school <query>', '搜索学校名称或域名，在终端选择后配置；也用于添加另一所学校')
  .option('--platform <name>', `学校搜索平台：${platformIds.join(' / ')}`)
  .option('--offline', '仅搜索本地学校预设，不联网查询目录')
  .option('--manual', '直接填写学校平台网址')
  .option('-y, --yes', '确认给定的学校参数和本机配置；不能跳过学校 MFA')
  .option('--no-login', '只配置，不打开学校授权页面或检查私有接口')
  .option('--no-codex', '只使用 CLI，不修改 Codex 接入')
  .option('--replace-plugin', '确认替换已安装的同名 lms-cli 插件；不删除学校数据'))
  .action(async o => {
    const result = await setup({ ...o, platform: o.platform ? Platform.parse(o.platform) : undefined, profile: profileId() });
    if (!process.stdout.isTTY || program.opts().json) return out(result);
    const labels: Record<string, string> = { runtime: '运行环境', school: '学校配置', codex: 'Codex 接入', connection: '平台连接', authorization: '学校授权' };
    for (const step of result.steps) {
      const detail = step.detail as any;
      const summary = step.step === 'runtime' ? `lms-cli ${detail.version} · ${detail.os}/${detail.arch}`
        : Array.isArray(detail?.checks) ? `${detail.label} · 身份与课程列表${step.ok ? '检查通过' : '检查未通过'}`
        : detail?.message ?? detail?.note ?? detail?.label ?? (typeof detail === 'string' ? detail : '');
      process.stdout.write(`${step.ok ? '完成' : '待处理'} · ${labels[step.step] ?? step.step}: ${summary}\n`);
      if (detail?.hint) process.stdout.write(`  ${detail.hint}\n`);
      for (const check of detail?.checks ?? []) if (!check.ok) {
        process.stdout.write(`  ${check.platform}: ${check.error?.message ?? '连接失败'}\n`);
        if (check.error?.hint) process.stdout.write(`  ${check.error.hint}\n`);
      }
    }
    process.stdout.write(`${result.next}\n`); if (!result.ok) process.exitCode = 1;
  });
program.command('connect').description('Connect a client without changing schools or opening login windows')
  .command('codex').option('-y, --yes', 'Confirm local Codex integration').option('--replace-plugin', 'Replace explicitly identified old lms-cli plugins')
  .action(async o => out(await connectCodex(o)));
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
  .option('--platform <name>', `${tokenPlatforms.join(' or ')}`, tokenPlatforms[0] ?? 'canvas')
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

const downloadPlatforms = platformDefinitions.filter(def => Boolean(platformDownloadTool(def.id))).map(def => def.id);
program.command('download <idOrUrl>').description(`Save one original file locally without replacing existing files (${downloadPlatforms.join(', ')})`)
  .option('--platform <name>', `${downloadPlatforms.join(' / ')}`)
  .option('--course <courseId>', 'Blackboard course ID (required when downloading from Blackboard)')
  .option('--source-file <name>', 'Pick one file by filename substring when a Blackboard content item has several')
  .requiredOption('--directory <path>', 'Absolute destination directory')
  .option('--filename <name>', 'Optional destination filename (no directory separators)')
  .option('--on-conflict <mode>', 'rename or error', 'rename')
  .option('--max-bytes <n>', 'Maximum download bytes (default 536870912, max 1073741824)')
  .action(async (idOrUrl, options) => {
    const p = await getProfile(profileId());
    const target = options.platform
      ? Platform.parse(options.platform)
      : /^https:\/\//i.test(idOrUrl)
        ? 'moodle'
        : (options.course || options.sourceFile ? 'blackboard' : 'canvas');
    const tool = platformDownloadTool(target);
    if (!tool) {
      throw new LmsError('UNSUPPORTED_PLATFORM', `Original file downloads are not supported for ${target}.`);
    }
    if (!p[target]) throw new LmsError('NOT_CONFIGURED', `${target} is not configured in this profile.`);
    const maxBytes = options.maxBytes !== undefined ? Number(options.maxBytes) : undefined;
    if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 1024 * 1024 * 1024)) {
      throw new LmsError('BAD_INPUT', '--max-bytes must be an integer between 1 and 1073741824.');
    }
    let args: Record<string, unknown>;
    if (target === 'canvas') {
      if (options.course || options.sourceFile) throw new LmsError('BAD_INPUT', '--course and --source-file are only valid for Blackboard downloads.');
      const numericId = Number(idOrUrl);
      if (!Number.isSafeInteger(numericId) || numericId <= 0) throw new LmsError('BAD_INPUT', 'Canvas downloads require a positive numeric file ID.');
      args = {
        file_id: numericId,
        directory: options.directory,
        ...(options.filename ? { filename: options.filename } : {}),
        on_conflict: options.onConflict,
        ...(maxBytes !== undefined ? { max_bytes: maxBytes } : {}),
      };
    } else if (target === 'blackboard') {
      if (!options.course) throw new LmsError('BAD_INPUT', 'Blackboard downloads require --course <courseId>.');
      args = {
        courseId: options.course,
        contentId: idOrUrl,
        directory: options.directory,
        ...(options.sourceFile ? { source_file: options.sourceFile } : {}),
        ...(options.filename ? { filename: options.filename } : {}),
        on_conflict: options.onConflict,
        ...(maxBytes !== undefined ? { max_bytes: maxBytes } : {}),
      };
    } else if (target === 'moodle') {
      if (options.course || options.sourceFile) throw new LmsError('BAD_INPUT', '--course and --source-file are only valid for Blackboard downloads.');
      args = {
        file_url: idOrUrl,
        directory: options.directory,
        ...(options.filename ? { filename: options.filename } : {}),
        on_conflict: options.onConflict,
        ...(maxBytes !== undefined ? { max_bytes: maxBytes } : {}),
      };
    } else {
      throw new LmsError('UNSUPPORTED_PLATFORM', `CLI download mapping not configured for ${target}; call ${tool} directly.`);
    }
    const status = await authStatus(p);
    if (!status.platforms.find(s => s.platform === target)?.authorized) {
      return out({ ok: false, error: { code: 'AUTH_REQUIRED', message: 'Complete school login, then retry this download.' }, authorization: startLogin(p, target) });
    }
    const result = await withBackend(p.id, b => b.call(p, tool, args));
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

function pickTargetPlatform(p: ReturnType<typeof Object>, explicit?: string) {
  if (explicit) return Platform.parse(explicit);
  const configured = platforms(p as any);
  if (configured.length === 1) return configured[0]!;
  throw new LmsError('BAD_INPUT', `Multiple platforms are configured (${configured.join(', ')}); pass --platform <name>.`);
}

program.command('upload <file>').description('Upload a local file to Canvas (personal or assignment staging) or Moodle draft area')
  .option('--platform <name>', `${platformIds.join(' / ')}`)
  .option('--course <id>', 'Canvas course ID (paired with --assignment to stage for a submission)')
  .option('--assignment <id>', 'Canvas assignment ID (paired with --course)')
  .option('--folder <path>', 'Canvas personal folder path when uploading to user files')
  .option('--itemid <id>', 'Existing Moodle draft itemid to append multiple files')
  .option('--filename <name>', 'Optional remote filename override')
  .option('--dry-run', 'Validate file size, SHA-256, and policy without uploading')
  .action(async (file, o) => {
    const filePath = resolve(file);
    out(await withBackend(profileId(), async (b, p) => {
      const target = pickTargetPlatform(p, o.platform);
      if (target === 'canvas') {
        const args: Record<string, unknown> = {
          file_path: filePath,
          ...(o.course !== undefined ? { course_id: Number(o.course) } : {}),
          ...(o.assignment !== undefined ? { assignment_id: Number(o.assignment) } : {}),
          ...(o.folder ? { folder_path: o.folder } : {}),
          ...(o.filename ? { filename: o.filename } : {}),
        };
        return b.write(p, 'canvas_upload_file', args, { dryRun: Boolean(o.dryRun) });
      }
      if (target === 'moodle') {
        const args: Record<string, unknown> = {
          file_path: filePath,
          ...(o.itemid !== undefined ? { itemid: Number(o.itemid) } : {}),
          ...(o.filename ? { filename: o.filename } : {}),
        };
        return b.write(p, 'moodle_upload_draft_file', args, { dryRun: Boolean(o.dryRun) });
      }
      throw new LmsError('UPLOAD_UNSUPPORTED', `Binary file upload is not yet implemented for ${target}. Blackboard currently supports text drafts/submissions via lms submit --platform blackboard.`);
    }));
  });

program.command('submit').description('Stage a draft or submit an assignment across Canvas, Moodle, or Blackboard')
  .option('--platform <name>', `${platformIds.join(' / ')}`)
  .option('--course <id>', 'Course ID (Canvas numeric ID or Blackboard courseId)')
  .requiredOption('--assignment <id>', 'Assignment ID (Canvas/Moodle numeric ID, or Blackboard columnId)')
  .option('--file <path>', 'Local file path to upload and attach (repeatable)', collect, [])
  .option('--file-id <id>', 'Pre-uploaded Canvas file ID (repeatable)', collect, [])
  .option('--draft-itemid <id>', 'Pre-uploaded Moodle draft itemid')
  .option('--text <text>', 'Text/HTML submission content')
  .option('--text-file <path>', 'Read submission text from a local UTF-8 file')
  .option('--url <url>', 'Submission URL (Canvas online_url)')
  .option('--comment <text>', 'Optional submission comment (Canvas)')
  .option('--draft', 'Save as draft / stage without final submission')
  .option('--allow-resubmit', 'Allow overwriting an existing submission (Canvas/Blackboard)')
  .option('--dry-run', 'Preview and validate without modifying the LMS')
  .option('--confirm', 'Explicitly confirm final submission')
  .action(async o => {
    const bodyText = o.textFile ? await readFile(resolve(o.textFile), 'utf8') : o.text;
    const filePaths = (o.file as string[]).map(f => resolve(f));
    const fileIds = (o.fileId as string[]).map(Number);
    out(await withBackend(profileId(), async (b, p) => {
      const target = pickTargetPlatform(p, o.platform);
      if (target === 'canvas') {
        if (!o.course) throw new LmsError('BAD_INPUT', 'Canvas submit requires --course <courseId>.');
        if (o.draft) {
          if (filePaths.length !== 1) throw new LmsError('BAD_INPUT', 'Canvas --draft staging accepts exactly one --file <path> to stage into the assignment submission slot.');
          return b.write(p, 'canvas_upload_file', {
            file_path: filePaths[0],
            course_id: Number(o.course),
            assignment_id: Number(o.assignment),
          }, { dryRun: Boolean(o.dryRun) });
        }
        const hasUpload = filePaths.length > 0 || fileIds.length > 0;
        const hasText = Boolean(bodyText?.trim());
        const hasUrl = Boolean(o.url);
        if ([hasUpload, hasText, hasUrl].filter(Boolean).length !== 1) {
          throw new LmsError('BAD_INPUT', 'Canvas submit requires exactly one submission payload: --file/--file-id, --text/--text-file, or --url.');
        }
        const submissionType = hasUpload ? 'online_upload' : hasUrl ? 'online_url' : 'online_text_entry';
        return b.write(p, 'canvas_submit_assignment', {
          course_id: Number(o.course),
          assignment_id: Number(o.assignment),
          submission_type: submissionType,
          ...(fileIds.length ? { file_ids: fileIds } : {}),
          ...(filePaths.length ? { file_paths: filePaths } : {}),
          ...(bodyText ? { body: bodyText } : {}),
          ...(o.url ? { url: o.url } : {}),
          ...(o.comment ? { comment: o.comment } : {}),
          ...(o.allowResubmit ? { allow_resubmit: true } : {}),
        }, { dryRun: Boolean(o.dryRun), confirm: Boolean(o.confirm) });
      }
      if (target === 'moodle') {
        const common = {
          assignment_id: Number(o.assignment),
          ...(bodyText ? { text: bodyText } : {}),
          ...(o.draftItemid !== undefined ? { draft_itemid: Number(o.draftItemid) } : {}),
          ...(filePaths.length ? { file_paths: filePaths } : {}),
        };
        if (o.draft) return b.write(p, 'moodle_save_assignment_draft', common, { dryRun: Boolean(o.dryRun) });
        return b.write(p, 'moodle_submit_assignment', common, { dryRun: Boolean(o.dryRun), confirm: Boolean(o.confirm) });
      }
      if (target === 'blackboard') {
        if (!o.course) throw new LmsError('BAD_INPUT', 'Blackboard submit requires --course <courseId>.');
        if (filePaths.length) throw new LmsError('UPLOAD_UNSUPPORTED', 'Blackboard file attachment upload is not yet supported; use --text or --text-file.');
        if (!bodyText) throw new LmsError('BAD_INPUT', 'Blackboard requires --text or --text-file.');
        if (o.draft) {
          return b.write(p, 'bb_save_draft', { courseId: o.course, columnId: o.assignment, text: bodyText }, { dryRun: Boolean(o.dryRun) });
        }
        return b.write(p, 'bb_submit_assignment', {
          courseId: o.course,
          columnId: o.assignment,
          text: bodyText,
          ...(o.allowResubmit ? { allowResubmit: true } : {}),
        }, { dryRun: Boolean(o.dryRun), confirm: Boolean(o.confirm) });
      }
      throw new LmsError('UNSUPPORTED_PLATFORM', `Submit helper is not configured for ${target}; use lms write <tool>.`);
    }));
  });

program.command('reply').description('Post a reply to a Canvas or Moodle course discussion (requires --confirm)')
  .option('--platform <name>', 'canvas or moodle')
  .option('--course <id>', 'Canvas course ID')
  .option('--topic <id>', 'Canvas discussion topic ID')
  .option('--entry <id>', 'Optional Canvas parent entry ID for nested reply')
  .option('--post <id>', 'Moodle parent forum post ID')
  .option('--subject <text>', 'Moodle reply subject')
  .requiredOption('--message <text>', 'Reply message content')
  .option('--dry-run', 'Validate without posting')
  .option('--confirm', 'Explicitly confirm posting this public course reply')
  .action(async o => {
    out(await withBackend(profileId(), async (b, p) => {
      const target = pickTargetPlatform(p, o.platform);
      if (target === 'canvas') {
        if (!o.course || !o.topic) throw new LmsError('BAD_INPUT', 'Canvas reply requires --course <id> and --topic <id>.');
        return b.write(p, 'canvas_reply_discussion', {
          course_id: Number(o.course),
          topic_id: Number(o.topic),
          ...(o.entry !== undefined ? { entry_id: Number(o.entry) } : {}),
          message: o.message,
        }, { dryRun: Boolean(o.dryRun), confirm: Boolean(o.confirm) });
      }
      if (target === 'moodle') {
        if (!o.post || !o.subject) throw new LmsError('BAD_INPUT', 'Moodle reply requires --post <id> and --subject <text>.');
        return b.write(p, 'moodle_reply_discussion', {
          post_id: Number(o.post),
          subject: o.subject,
          message: o.message,
        }, { dryRun: Boolean(o.dryRun), confirm: Boolean(o.confirm) });
      }
      throw new LmsError('UNSUPPORTED_PLATFORM', `Discussion replies are not supported for ${target}.`);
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
