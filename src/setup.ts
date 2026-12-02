import { addProfile, getProfile, initProfile, listPresets, loadConfig, platformUrlSchema, platforms, type Platform, type Profile } from './config.js';
import { platformDefinitions, platformSupportsCookieLogin } from './platforms/registry.js';
import { authRemediationHint, finishLogin, startLogin } from './auth/launch.js';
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
  mcp: 'Generic MCP',
};

async function detectToMatch(
  rawUrl: string,
  options: { offline?: boolean; yes?: boolean; interactiveMode: boolean },
  ask = question,
  print = (msg: string) => { process.stderr.write(`${msg}\n`); },
): Promise<SchoolMatch> {
  const detected: DetectedSchoolResult = await detectSchoolUrl(rawUrl, { offline: options.offline });
  if (detected.matchedPreset) {
    print(`Matched school preset: ${detected.matchedPreset.label} (${Object.entries(detected.matchedPreset.platforms).map(([k, v]) => `${k}: ${v}`).join(' · ')})`);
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
        `Could not automatically identify the LMS platform for ${detected.origin}.`,
        `Pass an explicit platform flag (${platformDefinitions.map(d => `--${d.id}`).join(' / ')}), e.g.: lms setup ${sampleFlag} ${detected.origin} --timezone ${detected.suggestedTimezone} --yes`,
      );
    }
    print(`Could not auto-detect the LMS platform for ${detected.origin}. Choose one:`);
    platformDefinitions.forEach((def, idx) => print(`  ${idx + 1}. ${def.label} (${def.id})`));
    for (;;) {
      const picked = (await ask('Enter platform number (q to cancel)')).trim().toLowerCase();
      if (picked === 'q') throw new LmsError('CANCELLED', 'Cancelled; no school configuration was saved.');
      const idx = Number(picked) - 1;
      const chosen = /^[1-9]\d*$/.test(picked) ? platformDefinitions[idx] : platformDefinitions.find(d => d.id === picked);
      if (chosen) {
        platform = chosen.id as Platform;
        baseUrl = chosen.supportsSubpath ? detected.baseUrl : detected.origin;
        break;
      }
      print('Enter a valid platform number or ID.');
    }
  } else {
    print(`Detected: ${platformDefinitions.find(d => d.id === platform)?.label ?? platform} · ${baseUrl} (${detected.reason})`);
  }

  if (options.yes && detected.timezoneSource === 'system') {
    print(`Note: timezone could not be inferred from the domain suffix; using local system timezone ${detected.suggestedTimezone} (pass --timezone to override).`);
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
    print(`\nWelcome to lms-cli school setup (supports ${supportedNames} at any institution).`);
    print('Tip: search by school name/domain, or paste any course/dashboard URL directly from your browser.\n');
    const first = (await ask('School name, domain, or pasted course URL (blank for manual entry, q to cancel)')).trim();
    if (!first || first.toLowerCase() === 'custom') return;
    if (first.toLowerCase() === 'q') throw new LmsError('CANCELLED', 'Cancelled; no school configuration was saved.');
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

/** Try to extract a clean base URL (preserving deployment subpath when allowed) if a user pastes a full course/dashboard link during manual entry. */
function tryExtractManualUrl(raw: string, supportsSubpath: boolean): { value?: string; autoExtracted?: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  const direct = platformUrlSchema(supportsSubpath).safeParse(trimmed);
  if (direct.success) return { value: direct.data, autoExtracted: false };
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
    throw new LmsError('BAD_INPUT', 'Choose school search, --url detection, or explicit platform URLs, not a mix.');
  }
  if (options.url !== undefined && (options.manual || platformDefinitions.some(p => options[p.id]))) {
    throw new LmsError('BAD_INPUT', '--url auto-detection cannot be combined with --manual or explicit platform URL flags.');
  }
  if (options.preset && discovery) throw new LmsError('BAD_INPUT', '--preset cannot be combined with school discovery flags.');
  if (options.preset && custom) throw new LmsError('BAD_INPUT', '--preset cannot be combined with custom school flags.');
  if (options.profile && (custom || options.preset || discovery)) throw new LmsError('BAD_INPUT', '--profile selects an existing profile and cannot be combined with new-school options.');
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
        'Interactive school selection requires a terminal. For non-interactive setup, pass --url, explicit platform URL flags, or --preset.',
        'Run `lms setup --url "https://your-school-url" --yes`, or `lms schools search "School Name"`.',
      );
    }
    const finder = find ?? discoverSchoolOrUrl;
    const selected = await finder(options.school, { platform: options.platform, offline: options.offline }, ask);
    if (selected) options = { ...options, ...selected.platforms, label: options.label || selected.name, timezone: options.timezone || selected.timezone };
  }

  if (preset && preset !== 'custom') {
    const p = (await listPresets()).find(item => item.name === preset)?.profile;
    if (!p) throw new LmsError('BAD_INPUT', 'Unknown preset. Run `lms presets` to list available schools.');
    if (!options.yes && !await approve(`Connect ${p.label} (${platforms(p).map(k => p[k]).join(', ')}, timezone ${p.timezone})?`)) throw new LmsError('CANCELLED', 'Cancelled; no school configuration was saved.');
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
            ? `${label} requires a clean HTTPS origin or subpath prefix (e.g. https://school.edu/${id}), without /login, course paths, or credentials.`
            : `${label} requires a clean HTTPS origin, without /login, course paths, or credentials.`,
        );
      }
      fields[id] = parsed.data;
      continue;
    }
    if (anyPresetOrigin) continue;

    const promptText = supportsSubpath
      ? `${label} URL (paste homepage or course link; subpaths like /${id} are kept; press Enter to skip)`
      : `${label} URL (paste homepage or course link; press Enter to skip)`;
    for (;;) {
      const raw = (await ask(promptText)).trim();
      if (!raw) break;
      const extracted = tryExtractManualUrl(raw, Boolean(supportsSubpath));
      if (extracted.value) {
        if (extracted.autoExtracted) {
          process.stderr.write(`  Extracted clean ${label} base URL: ${extracted.value}\n`);
        }
        fields[id] = extracted.value;
        break;
      }
      if (ask !== question) {
        throw new LmsError('BAD_INPUT', `${label} requires a valid HTTPS base URL without /login, course paths, or credentials.`);
      }
      process.stderr.write(`  Invalid URL format. Enter an address like https://${id}.example.edu (or press Enter to skip).\n`);
    }
  }

  const origin = platformDefinitions.map(p => fields[p.id]).find(Boolean);
  if (!origin) throw new LmsError('BAD_INPUT', 'Provide at least one LMS platform URL.');

  const hostname = new URL(origin).hostname;
  const suggestedId = hostname.replace(/[^a-z0-9]+/g, '-').slice(0, 36);
  const defaultLabel = options.label || hostname;
  fields.label = options.label || (!options.yes && ask === question && interactive() ? (await ask('School display name', defaultLabel)) : defaultLabel);

  const tzHint = suggestTimezoneForHost(hostname);
  fields.timezone = options.timezone || (options.yes ? undefined : await ask(
    tzHint.source === 'tld' ? 'School IANA timezone (suggested from domain suffix; press Enter to confirm)' : 'School IANA timezone (verify this matches your school location)',
    tzHint.timezone,
  ));
  if (!fields.timezone) throw new LmsError('INPUT_REQUIRED', 'Non-interactive setup requires an explicit IANA timezone.', 'Add --timezone Europe/London (or your school IANA timezone).');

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
  if (!options.yes && !await approve(`Save ${fields.label} (${platformDefinitions.map(p => fields[p.id]).filter(Boolean).join(', ')}, timezone ${fields.timezone})?`)) throw new LmsError('CANCELLED', 'Cancelled; no school configuration was saved.');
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
      if (!valid.has(c)) throw new LmsError('BAD_INPUT', `Unknown client "${c}". Supported values: codex, claude, claude-desktop, cursor, mcp, all, or none.`);
      const target = c as ClientTarget;
      if (!unique.includes(target)) unique.push(target);
    }
    return unique;
  }
  if (options.codex === false) return [];

  // In interactive setup, offer optional AI client integration while keeping standalone CLI first-class.
  if (!options.yes && interactive() && ask === question) {
    const { detected } = detectInstalledClients();
    const defaultAnswer = detected.length ? detected.join(',') : 'none';
    process.stderr.write(
      detected.length
        ? `\nDetected local AI client(s): ${detected.map(c => CLIENT_LABELS[c]).join(', ')}\n`
        : '\nNo Codex / Claude Code / Cursor installation detected; continuing with standalone CLI (run `lms connect <client>` or `lms guide --mode cli` anytime).\n',
    );
    const answer = (await ask('Optional AI client(s) to connect (comma-separated: codex / claude / claude-desktop / cursor / none)', defaultAnswer)).trim().toLowerCase();
    if (!answer || answer === 'none' || answer === 'n') return [];
    const tokens = answer.split(/[\s,]+/).filter(Boolean);
    const expanded = tokens.flatMap(tok => tok === 'all' ? (['codex', 'claude', 'cursor'] as string[]) : [tok]);
    const valid = new Set<string>(['codex', 'claude', 'claude-desktop', 'cursor', 'mcp']);
    const chosen: ClientTarget[] = [];
    for (const t of expanded) {
      if (valid.has(t) && !chosen.includes(t as ClientTarget)) chosen.push(t as ClientTarget);
    }
    return chosen;
  }

  // CLI-first: non-interactive setup without --client never forces a specific harness plugin.
  return [];
}

function buildQuickStartNext(p: Profile, connectedClients: ClientTarget[], ready: boolean, resume: string): string {
  if (!ready) return `Run \`${resume}\` to finish sign-in, or address any failed step above. Existing profiles and defaults are preserved.`;
  const commands = [
    `lms --profile ${p.id} overview --days 7`,
    `lms --profile ${p.id} courses`,
  ];
  const clientHint = connectedClients.length
    ? `Connected: ${connectedClients.map(c => CLIENT_LABELS[c]).join(', ')} (open a new chat session to pick up MCP tools).`
    : 'Ready for standalone CLI or any third-party agent harness (`lms guide --mode cli`, `lms capabilities --compact`, or `lms connect <client>`).';
  return `Connected to ${p.label}! Try: ${commands.join('  or  ')}. ${clientHint} To opt in to uploads/submissions later, run \`lms profiles writes ${p.id} --mode draft --yes\`.`;
}

export async function setup(options: SetupOptions) {
  const steps: Array<{ step: string; ok: boolean; detail: unknown }> = [];
  const local = await diagnostics();
  steps.push({ step: 'runtime', ok: local.nativeKeyringModuleLoads, detail: local });
  if (!local.nativeKeyringModuleLoads) return { ok: false, steps, next: 'Re-run the installer to repair local native dependencies. Existing school profiles are preserved.' };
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
          const cookieMissing = missing.filter(platformSupportsCookieLogin);
          const nonCookieMissing = missing.filter(pl => !platformSupportsCookieLogin(pl));
          if (!cookieMissing.length) {
            throw new LmsError(
              'AUTH_REQUIRED',
              `Sign-in required for ${nonCookieMissing.join(', ')}.`,
              nonCookieMissing.map(pl => authRemediationHint(p.id, pl)).join(' '),
            );
          }
          if (!options.yes && !interactive()) throw new LmsError('INPUT_REQUIRED', 'School sign-in is required. Run `lms setup` in an interactive terminal, or pass `--no-login` to save config first.');
          process.stderr.write(`Opening your school sign-in window for ${p.label}. Already authorized platforms will not prompt again.\n`);
          const allCookie = platforms(p).filter(platformSupportsCookieLogin);
          for (const platform of cookieMissing.length === allCookie.length ? [undefined] : cookieMissing) {
            const job = startLogin(p, platform);
            const state = await finishLogin(job.id);
            if (state !== 'finished') throw new LmsError('AUTH_REQUIRED', `Sign-in did not finish or was cancelled. Profile was saved; run \`${resume}\` to continue.`);
          }
          const after = await withBackend(p.id, (b, profile) => b.check(profile));
          ready = after.ok;
          steps.push({ step: 'connection', ok: ready, detail: after });
        }
      }
    } catch (error) { steps.push({ step: 'connection', ok: false, detail: publicError(error) }); }
  } else steps.push({ step: 'authorization', ok: true, detail: `Sign-in skipped; run \`${resume}\` or \`lms --profile ${p.id} auth login\` when ready.` });
  return {
    ok: steps.every(s => s.ok),
    profile: p.id,
    ready,
    steps,
    next: buildQuickStartNext(p, connectedClients, ready, resume),
  };
}
