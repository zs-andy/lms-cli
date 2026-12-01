import { addProfile, getProfile, initProfile, listPresets, loadConfig, platformUrlSchema, platforms, type Platform, type Profile } from './config.js';
import { platformDefinitions } from './platforms/registry.js';
import { finishLogin, startLogin } from './auth/launch.js';
import { withBackend } from './backend.js';
import { connectClient, detectInstalledClients, type ClientTarget } from './clients.js';
import { detectSchoolUrl, looksLikeSchoolUrl, suggestTimezoneForHost, type DetectedSchoolResult } from './detect.js';
import { extractCandidateSubpathBase } from './url.js';
import { LmsError, publicError } from './errors.js';
import { confirm, interactive, question } from './terminal.js';
import { VERSION } from './version.js';
import { installedElectron } from './auth/runtime.js';
import { selectSchool } from './school-selection.js';
import type { SchoolMatch, SchoolSearchOptions } from './schools.js';

export type SetupClientOption = ClientTarget | 'all' | 'none';
export type SetupOptions = Partial<Profile> & SchoolSearchOptions & {
  school?: string;
  url?: string;
  manual?: boolean;
  preset?: string;
  yes?: boolean;
  login?: boolean;
  codex?: boolean;
  client?: SetupClientOption | SetupClientOption[];
  replacePlugin?: boolean;
  profile?: string;
};

const CLIENT_LABELS: Record<ClientTarget, string> = {
  codex: 'Codex',
  claude: 'Claude Code',
  'claude-desktop': 'Claude Desktop',
  cursor: 'Cursor',
  mcp: '通用 MCP',
};

async function detectToMatch(
  rawUrl: string,
  options: { offline?: boolean; yes?: boolean; interactiveMode: boolean },
  ask = question,
  print = (msg: string) => { process.stderr.write(`${msg}\n`); },
): Promise<SchoolMatch> {
  const detected: DetectedSchoolResult = await detectSchoolUrl(rawUrl, { offline: options.offline });
  if (detected.matchedPreset) {
    print(`已识别学校预设：${detected.matchedPreset.label}（${Object.entries(detected.matchedPreset.platforms).map(([k, v]) => `${k}: ${v}`).join(' · ')}）`);
    return {
      id: `preset:${detected.matchedPreset.name}`,
      name: detected.matchedPreset.label,
      source: 'preset',
      platforms: detected.matchedPreset.platforms,
      timezone: detected.matchedPreset.timezone,
    };
  }

  let platform = detected.platform;
  let baseUrl = detected.baseUrl;
  if (!platform) {
    if (options.yes || !options.interactiveMode) {
      const sampleFlag = `--${platformDefinitions[0]!.id}`;
      throw new LmsError(
        'INPUT_REQUIRED',
        `未能自动识别 ${detected.origin} 所属的学习平台类型。`,
        `请显式指定平台参数（${platformDefinitions.map(d => `--${d.id}`).join(' / ')}），例如：lms setup ${sampleFlag} ${detected.origin} --timezone ${detected.suggestedTimezone} --yes`,
      );
    }
    print(`未自动识别出 ${detected.origin} 的平台类型，请手动选择：`);
    platformDefinitions.forEach((def, idx) => print(`  ${idx + 1}. ${def.label} (${def.id})`));
    for (;;) {
      const picked = (await ask('输入平台编号（q 取消）')).trim().toLowerCase();
      if (picked === 'q') throw new LmsError('CANCELLED', '已取消；没有保存学校配置。');
      const idx = Number(picked) - 1;
      const chosen = /^[1-9]\d*$/.test(picked) ? platformDefinitions[idx] : platformDefinitions.find(d => d.id === picked);
      if (chosen) {
        platform = chosen.id as Platform;
        baseUrl = chosen.supportsSubpath ? detected.baseUrl : detected.origin;
        break;
      }
      print('请输入有效的平台编号或名称。');
    }
  } else {
    print(`已识别：${platformDefinitions.find(d => d.id === platform)?.label ?? platform} · ${baseUrl}（${detected.reason}）`);
  }

  if (options.yes && detected.timezoneSource === 'system') {
    print(`提示：未从域名后缀推断出时区，暂使用本机时区 ${detected.suggestedTimezone}（如与学校所在地不同，请加 --timezone 指定）。`);
  }

  return {
    id: `detected:${new URL(baseUrl).hostname}`,
    name: detected.suggestedLabel,
    source: 'detected',
    platforms: { [platform]: baseUrl } as Partial<Record<Platform, string>>,
    timezone: detected.timezoneSource === 'tld' || options.yes ? detected.suggestedTimezone : undefined,
  };
}

/** Interactive discovery that seamlessly accepts EITHER a school name OR any pasted browser LMS URL. */
async function discoverSchoolOrUrl(
  initialQuery: string | undefined,
  options: SchoolSearchOptions = {},
  ask = question,
): Promise<SchoolMatch | undefined> {
  const print = (msg: string) => { process.stderr.write(`${msg}\n`); };
  if (!initialQuery) {
    const supportedNames = platformDefinitions.map(p => p.label).join(' / ');
    print(`\n欢迎使用 lms-cli 学校接入向导（支持任意高校的 ${supportedNames}）。`);
    print('提示：你可以输入学校名称搜索，或直接粘贴浏览器中任意课程/仪表盘链接。\n');
    const first = (await ask('学校名称、域名，或直接粘贴课程页网址（留空手动填写，q 取消）')).trim();
    if (!first || first.toLowerCase() === 'custom') return;
    if (first.toLowerCase() === 'q') throw new LmsError('CANCELLED', '已取消；没有保存学校配置。');
    if (looksLikeSchoolUrl(first)) {
      return detectToMatch(first, { offline: options.offline, interactiveMode: true }, ask, print);
    }
    return selectSchool(first, options, ask);
  }
  if (looksLikeSchoolUrl(initialQuery)) {
    return detectToMatch(initialQuery, { offline: options.offline, interactiveMode: true }, ask, print);
  }
  return selectSchool(initialQuery, options, ask);
}

/** Try to extract a clean base URL (preserving deployment subpath when allowed) if a student pastes a full course/dashboard link during manual entry. */
function tryExtractManualUrl(raw: string, supportsSubpath: boolean): { value?: string; autoExtracted?: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  const direct = platformUrlSchema(supportsSubpath).safeParse(trimmed);
  if (direct.success) return { value: direct.data, autoExtracted: false };
  // Try adding https:// or stripping course/login leaf paths safely while keeping valid subpaths (e.g. /moodle)
  try {
    const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    const parsed = new URL(withScheme);
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) return {};
    if (parsed.port === '80' || parsed.port === '443') parsed.port = '';
    parsed.protocol = 'https:';
    const candidate = supportsSubpath ? extractCandidateSubpathBase(parsed) : parsed.origin;
    const normalized = platformUrlSchema(supportsSubpath).safeParse(candidate);
    if (normalized.success) return { value: normalized.data, autoExtracted: true };
  } catch { /* fall through */ }
  return {};
}

export async function chooseProfile(options: SetupOptions, ask = question, approve = confirm, find?: typeof selectSchool) {
  const existing = await loadConfig();
  const hasOrigins = platformDefinitions.some(p => options[p.id]);
  const custom = Boolean(options.id || options.label || options.timezone || hasOrigins);
  const discovery = options.school !== undefined || options.url !== undefined || Boolean(options.manual || options.platform || options.offline);
  if (options.school !== undefined && (options.manual || options.url !== undefined || platformDefinitions.some(p => options[p.id]))) {
    throw new LmsError('BAD_INPUT', '请选择学校搜索、网址自动识别或手动网址配置，不要混用。');
  }
  if (options.url !== undefined && (options.manual || platformDefinitions.some(p => options[p.id]))) {
    throw new LmsError('BAD_INPUT', '--url 自动识别不能与 --manual 或显式平台地址参数混用。');
  }
  if (options.preset && discovery) throw new LmsError('BAD_INPUT', '预设不能与学校搜索参数混用。');
  if (options.preset && custom) throw new LmsError('BAD_INPUT', '预设不能与自定义学校参数混用。');
  if (options.profile && (custom || options.preset || discovery)) throw new LmsError('BAD_INPUT', '--profile 选择已有账号，不能与新增学校参数混用。');
  if (options.profile) return getProfile(options.profile);
  if (!custom && !options.preset && !discovery && existing.active) return getProfile();

  const isInteractive = ask !== question || interactive();
  const preset = options.preset;

  if (options.url !== undefined) {
    const detected = await detectToMatch(options.url, { offline: options.offline, yes: options.yes, interactiveMode: isInteractive }, ask);
    options = {
      ...options,
      ...detected.platforms,
      label: options.label || detected.name,
      timezone: options.timezone || detected.timezone,
    };
  } else if (!preset && !options.manual && !hasOrigins) {
    if (options.yes || (ask === question && !interactive())) {
      throw new LmsError(
        'INPUT_REQUIRED',
        '搜索结果需要在终端选择并核对网址。非交互配置请提供明确的平台地址、--url 或预设。',
        '运行 lms setup --url "https://你的学校网址" --yes，或 lms schools search "学校名称"。',
      );
    }
    const finder = find ?? discoverSchoolOrUrl;
    const selected = await finder(options.school, { platform: options.platform, offline: options.offline }, ask);
    if (selected) options = { ...options, ...selected.platforms, label: options.label || selected.name, timezone: options.timezone || selected.timezone };
  }

  if (preset && preset !== 'custom') {
    const p = (await listPresets()).find(item => item.name === preset)?.profile;
    if (!p) throw new LmsError('BAD_INPUT', '未知预设。运行 lms presets 查看可选学校。');
    if (!options.yes && !await approve(`连接 ${p.label}，${platforms(p).map(k => p[k]).join('、')}，时区 ${p.timezone}？`)) throw new LmsError('CANCELLED', '已取消；没有保存学校配置。');
    return initProfile({ preset });
  }

  const fields: Partial<Profile> = {};
  const anyPresetOrigin = platformDefinitions.some(p => options[p.id]);
  for (const { id, label, supportsSubpath } of platformDefinitions) {
    if (options[id] !== undefined) {
      const parsed = platformUrlSchema(Boolean(supportsSubpath)).safeParse(options[id]!.trim());
      if (!parsed.success) {
        throw new LmsError(
          'BAD_INPUT',
          supportsSubpath
            ? `${label} 请使用 HTTPS 根网址或干净的子路径前缀（如 https://school.edu/${id}），不含 /login、课程路径或账号参数。`
            : `${label} 请使用 HTTPS 根网址，不含 /login、课程路径或账号参数。`,
        );
      }
      fields[id] = parsed.data;
      continue;
    }
    if (anyPresetOrigin) continue;

    const promptText = supportsSubpath
      ? `${label} 网址（可直接粘贴主页/课程链接，支持 /${id} 子路径；不用请直接回车）`
      : `${label} 网址（可直接粘贴主页/课程链接；不用请直接回车）`;
    for (;;) {
      const raw = (await ask(promptText)).trim();
      if (!raw) break;
      const extracted = tryExtractManualUrl(raw, Boolean(supportsSubpath));
      if (extracted.value) {
        if (extracted.autoExtracted) {
          process.stderr.write(`  已自动提取 ${label} 根地址：${extracted.value}\n`);
        }
        fields[id] = extracted.value;
        break;
      }
      if (ask !== question) {
        throw new LmsError('BAD_INPUT', `${label} 请使用 HTTPS 根网址，不含 /login、课程路径或账号参数。`);
      }
      process.stderr.write(`  网址格式无效，请输入类似 https://${id}.example.edu 的学校地址（留空跳过）。\n`);
    }
  }

  const origin = platformDefinitions.map(p => fields[p.id]).find(Boolean);
  if (!origin) throw new LmsError('BAD_INPUT', '至少提供一个学习平台网址。');

  const hostname = new URL(origin).hostname;
  const suggestedId = hostname.replace(/[^a-z0-9]+/g, '-').slice(0, 36);
  const defaultLabel = options.label || hostname;
  fields.label = options.label || (!options.yes && ask === question && interactive() ? (await ask('学校显示名称', defaultLabel)) : defaultLabel);

  const tzHint = suggestTimezoneForHost(hostname);
  fields.timezone = options.timezone || (options.yes ? undefined : await ask(
    tzHint.source === 'tld' ? '学校时区（已按学校域名后缀建议，可直接回车确认）' : '学校时区（请核对，不一定等于电脑时区）',
    tzHint.timezone,
  ));
  if (!fields.timezone) throw new LmsError('INPUT_REQUIRED', '非交互配置需要明确学校时区。', '请添加 --timezone Asia/Hong_Kong 等 IANA 时区。');

  if (options.id) {
    const sameId = existing.profiles.find(p => p.id === options.id);
    if (sameId && Object.entries(fields).every(([k, v]) => sameId[k as keyof Profile] === v) && platforms(sameId).every(k => fields[k] === sameId[k])) return sameId;
    fields.id = options.id;
  } else {
    const same = existing.profiles.find(p => Object.entries(fields).every(([k, v]) => p[k as keyof Profile] === v) && platforms(p).every(k => fields[k] === p[k]));
    if (same) return same;
    fields.id = suggestedId;
    for (let n = 2; existing.profiles.some(p => p.id === fields.id); n++) fields.id = `${suggestedId}-${n}`;
  }
  if (!options.yes && !await approve(`保存 ${fields.label}，${platformDefinitions.map(p => fields[p.id]).filter(Boolean).join('、')}，时区 ${fields.timezone}？`)) throw new LmsError('CANCELLED', '已取消；没有保存学校配置。');
  return addProfile(fields);
}

export async function diagnostics() {
  let authorizationRuntimeInstalled = false, nativeKeyringModuleLoads = false;
  authorizationRuntimeInstalled = Boolean(installedElectron());
  try { await import('@napi-rs/keyring'); nativeKeyringModuleLoads = true; } catch {}
  const clients = detectInstalledClients();
  return {
    version: VERSION,
    node: process.version,
    os: process.platform,
    arch: process.arch,
    authorizationRuntimeInstalled,
    nativeKeyringModuleLoads,
    detectedClients: clients.detected,
  };
}

async function resolveSetupClients(options: SetupOptions, ask = question): Promise<ClientTarget[]> {
  if (options.client !== undefined) {
    const raw = Array.isArray(options.client) ? options.client : [options.client];
    if (raw.includes('none')) return [];
    const expanded = raw.flatMap(item => item === 'all' ? (['codex', 'claude', 'cursor'] as string[]) : [item as string]);
    const valid = new Set<string>(['codex', 'claude', 'claude-desktop', 'cursor', 'mcp']);
    const unique: ClientTarget[] = [];
    for (const c of expanded) {
      if (!valid.has(c)) throw new LmsError('BAD_INPUT', `未知客户端 "${c}"。支持 codex、claude、claude-desktop、cursor、mcp、all 或 none。`);
      const target = c as ClientTarget;
      if (!unique.includes(target)) unique.push(target);
    }
    return unique;
  }
  if (options.codex === false) return [];

  // In interactive terminal setup, auto-detect installed AI clients so non-Codex users never hit an unnecessary Codex error.
  if (!options.yes && interactive() && ask === question) {
    const { detected } = detectInstalledClients();
    const defaultAnswer = detected.length ? detected.join(',') : 'none';
    process.stderr.write(
      detected.length
        ? `\n检测到本机已安装的 AI 客户端：${detected.map(c => CLIENT_LABELS[c]).join('、')}\n`
        : '\n未检测到 Codex / Claude Code / Cursor，默认仅使用命令行 CLI（后续可随时运行 lms connect <client>）。\n',
    );
    const answer = (await ask('要接入哪些 AI 客户端？（逗号分隔：codex / claude / claude-desktop / cursor / none）', defaultAnswer)).trim().toLowerCase();
    if (!answer || answer === 'none' || answer === 'n') return [];
    const tokens = answer.split(/[\s,，]+/).filter(Boolean);
    const expanded = tokens.flatMap(tok => tok === 'all' ? (['codex', 'claude', 'cursor'] as string[]) : [tok]);
    const valid = new Set<string>(['codex', 'claude', 'claude-desktop', 'cursor', 'mcp']);
    const chosen: ClientTarget[] = [];
    for (const t of expanded) {
      if (valid.has(t) && !chosen.includes(t as ClientTarget)) chosen.push(t as ClientTarget);
    }
    return chosen;
  }

  return ['codex'];
}

function buildQuickStartNext(p: Profile, connectedClients: ClientTarget[], ready: boolean, resume: string): string {
  if (!ready) return `运行 ${resume} 继续，或按失败步骤的提示处理。已有账号和默认选择均保留。`;
  const configured = platforms(p);
  const firstPlatform = configured[0]!;
  const commands = [
    `lms --profile ${p.id} overview --days 7`,
    `lms --profile ${p.id} ${firstPlatform} courses`,
  ];
  const clientHint = connectedClients.length
    ? `已接入 ${connectedClients.map(c => CLIENT_LABELS[c]).join(' / ')}（首次接入请新开对话窗口）。`
    : '如需接入 AI 客户端，可随时运行 lms connect claude / cursor / codex。';
  return `已连接 ${p.label}！试一下：${commands.join('  或  ')}。${clientHint} 如需开启上传/提交，请运行 lms profiles writes ${p.id} --mode draft --yes。`;
}

export async function setup(options: SetupOptions) {
  const steps: Array<{ step: string; ok: boolean; detail: unknown }> = [];
  const local = await diagnostics();
  steps.push({ step: 'runtime', ok: local.nativeKeyringModuleLoads, detail: local });
  if (!local.nativeKeyringModuleLoads) return { ok: false, steps, next: '运行安装命令修复当前系统的依赖。不会删除已有学校配置。' };
  const p = await chooseProfile(options);
  const resume = `lms --profile ${p.id} setup`;
  steps.push({ step: 'school', ok: true, detail: { id: p.id, label: p.label, timezone: p.timezone, platforms: Object.fromEntries(platforms(p).map(k => [k, p[k]])) } });
  const selectedClients = await resolveSetupClients(options);
  const connectedClients: ClientTarget[] = [];
  for (const client of selectedClients) {
    try {
      steps.push({ step: client, ok: true, detail: await connectClient(client, { replacePlugin: options.replacePlugin }) });
      connectedClients.push(client);
    } catch (error) {
      steps.push({ step: client, ok: false, detail: publicError(error) });
    }
  }
  let ready = false;
  if (options.login !== false) {
    try {
      const before = await withBackend(p.id, (b, profile) => b.check(profile));
      if (before.ok) { ready = true; steps.push({ step: 'connection', ok: true, detail: before }); }
      else {
        const missing = [...new Set(before.checks.filter(c => c.error?.code === 'AUTH_REQUIRED').map(c => c.platform))];
        if (!missing.length) { steps.push({ step: 'connection', ok: false, detail: before }); }
        else {
          if (!options.yes && !interactive()) throw new LmsError('INPUT_REQUIRED', '学校需要登录；请在终端运行 lms setup，或加 --no-login 先完成配置。');
          process.stderr.write(`只有授权这一步需要学校网页：请完成 ${p.label} 的登录及 MFA。已有有效授权的平台不会重复登录。\n`);
          for (const platform of missing.length === platforms(p).length ? [undefined] : missing) {
            const job = startLogin(p, platform);
            const state = await finishLogin(job.id);
            if (state !== 'finished') throw new LmsError('AUTH_REQUIRED', `登录未完成或已取消。配置已保留，运行 ${resume} 继续。`);
          }
          const after = await withBackend(p.id, (b, profile) => b.check(profile));
          ready = after.ok;
          steps.push({ step: 'connection', ok: ready, detail: after });
        }
      }
    } catch (error) { steps.push({ step: 'connection', ok: false, detail: publicError(error) }); }
  } else steps.push({ step: 'authorization', ok: true, detail: `已跳过登录；运行 ${resume} 完成授权和连接检查。` });
  return {
    ok: steps.every(s => s.ok),
    profile: p.id,
    ready,
    steps,
    next: buildQuickStartNext(p, connectedClients, ready, resume),
  };
}
