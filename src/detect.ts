import { isIP } from 'node:net';
import { listPresets, type Platform } from './config.js';
import { LmsError } from './errors.js';
import { platformDefinitions } from './platforms/registry.js';
import type { DetectResponseContext, PlatformDefinition } from './platforms/types.js';
import { extractCandidateSubpathBase, normalizePlatformUrl } from './url.js';

const registeredPlatforms: readonly PlatformDefinition[] = platformDefinitions;

const MAX_PROBE_BYTES = 32 * 1024;
const PROBE_TIMEOUT_MS = 4_000;
const unsafeText = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;

const TLD_TIMEZONES: ReadonlyArray<readonly [string, string]> = [
  ['.edu.hk', 'Asia/Hong_Kong'],
  ['.hk', 'Asia/Hong_Kong'],
  ['.edu.mo', 'Asia/Macau'],
  ['.mo', 'Asia/Macau'],
  ['.edu.cn', 'Asia/Shanghai'],
  ['.ac.cn', 'Asia/Shanghai'],
  ['.cn', 'Asia/Shanghai'],
  ['.edu.tw', 'Asia/Taipei'],
  ['.tw', 'Asia/Taipei'],
  ['.edu.sg', 'Asia/Singapore'],
  ['.sg', 'Asia/Singapore'],
  ['.ac.jp', 'Asia/Tokyo'],
  ['.jp', 'Asia/Tokyo'],
  ['.ac.kr', 'Asia/Seoul'],
  ['.kr', 'Asia/Seoul'],
  ['.edu.my', 'Asia/Kuala_Lumpur'],
  ['.my', 'Asia/Kuala_Lumpur'],
  ['.ac.uk', 'Europe/London'],
  ['.uk', 'Europe/London'],
  ['.edu.au', 'Australia/Sydney'],
  ['.au', 'Australia/Sydney'],
  ['.ac.nz', 'Pacific/Auckland'],
  ['.nz', 'Pacific/Auckland'],
  ['.ac.in', 'Asia/Kolkata'],
  ['.in', 'Asia/Kolkata'],
  ['.de', 'Europe/Berlin'],
  ['.fr', 'Europe/Paris'],
  ['.nl', 'Europe/Amsterdam'],
  ['.ch', 'Europe/Zurich'],
  ['.se', 'Europe/Stockholm'],
  ['.ie', 'Europe/Dublin'],
];

const HTML_ENTITIES: Readonly<Record<string, string>> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&#x27;': "'",
  '&apos;': "'",
  '&nbsp;': ' ',
  '&ndash;': '–',
  '&#8211;': '–',
  '&mdash;': '—',
  '&#8212;': '—',
};

export interface DetectedSchoolResult {
  ok: true;
  input: string;
  matchedPreset?: { name: string; label: string; timezone: string; platforms: Partial<Record<Platform, string>> };
  platform: Platform | null;
  baseUrl: string;
  origin: string;
  suggestedLabel: string;
  suggestedTimezone: string;
  timezoneSource: 'preset' | 'tld' | 'system';
  confidence: 'high' | 'medium' | 'low';
  reason: string;
  probed: boolean;
  /** Additional platforms from a matched preset, if any. */
  platforms: Partial<Record<Platform, string>>;
}

const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.invalid', '.test', '.home.arpa'] as const;

/** Reject loopback, private IP literals, IPv6 brackets, and internal hostnames before any network probe (anti-SSRF). */
export function isPublicHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (!host || host.length > 253 || host.startsWith('[') || host.endsWith(']')) return false;
  if (isIP(host) || !host.includes('.')) return false;
  if (host === 'localhost' || BLOCKED_HOST_SUFFIXES.some(suffix => host.endsWith(suffix))) {
    return false;
  }
  return host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label) && label.length <= 63);
}

/** Detect whether free-form input looks like a URL, domain+path, or known LMS platform hostname. */
export function looksLikeSchoolUrl(input: string): boolean {
  const trimmed = input.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  if (/^https?:\/\//i.test(trimmed)) return true;
  // Bare domain with path (e.g. school.edu/courses/123 or elearn.uni.edu/subpath)
  if (/^[a-z0-9.-]+\.[a-z]{2,}\/[^\s]*$/i.test(trimmed)) return true;
  // Bare public hostname that directly matches any registered platform's URL heuristic
  if (isPublicHostname(trimmed)) {
    try {
      const parsed = new URL(`https://${trimmed}`);
      if (platformDefinitions.some(def => Boolean(def.detect?.matchUrl?.(parsed)))) return true;
    } catch { /* ignore */ }
  }
  return false;
}

/** Suggest an IANA timezone based on academic country TLD, falling back to the local system timezone. */
export function suggestTimezoneForHost(hostname: string): { timezone: string; source: 'tld' | 'system' } {
  const host = hostname.toLowerCase();
  for (const [suffix, tz] of TLD_TIMEZONES) {
    if (host.endsWith(suffix)) return { timezone: tz, source: 'tld' };
  }
  return { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', source: 'system' };
}

function parseCandidateUrl(rawInput: string): URL {
  const trimmed = rawInput.trim();
  if (!trimmed || unsafeText.test(trimmed) || trimmed.length > 2048) {
    throw new LmsError('BAD_INPUT', 'Enter a valid school LMS URL.');
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new LmsError('BAD_INPUT', 'Invalid URL format. Paste a full https:// school LMS URL.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new LmsError('BAD_INPUT', 'Only HTTPS school URLs are supported.');
  }
  if (parsed.username || parsed.password) {
    throw new LmsError('BAD_INPUT', 'URL must not contain embedded credentials.');
  }
  if (!isPublicHostname(parsed.hostname)) {
    throw new LmsError('BAD_INPUT', 'Use a public school domain; IP addresses and internal hostnames are not supported.');
  }
  // Always upgrade http:// to https:// and strip default HTTP/HTTPS ports for clean origins.
  if (parsed.port === '80' || parsed.port === '443') parsed.port = '';
  parsed.protocol = 'https:';
  return parsed;
}

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(?:amp|lt|gt|quot|apos|nbsp|ndash|mdash|#39|#x27|#8211|#8212);/gi, m => HTML_ENTITIES[m.toLowerCase()] ?? m);
}

function sanitizeSiteTitle(rawTitle: string | undefined, fallbackHost: string): string {
  if (!rawTitle) return fallbackHost;
  const normalized = decodeHtmlEntities(rawTitle)
    .replace(unsafeText, '')
    .trim()
    .split(/\s+/)
    .join(' ');
  const parts = normalized.split(/\s*[:\uff1a|\-\u2013\u2014]\s*/).filter(Boolean);
  // Strip common English and localized LMS login/home/dashboard boilerplate segments.
  const isBoilerplate = (s: string) =>
    /^(?:log\s?in(?:\s+to(?:\s+the\s+site)?)?|sign\s?in|dashboard|home|anmelden|connexion|iniciar sesi[\u00f3o]n)$/i.test(s)
    || /^(?:\u767b\s?[\u5f55\u9646\u5165\u9304]|\u7528\u6237\u767b[\u5f55\u9646]|\u7cfb\u7edf\u767b[\u5f55\u9646]|\u7edf\u4e00\u8eab\u4efd\u8ba4\u8bc1|\u7d71\u4e00\u8eab\u4efd\u8a8d\u8b49|\u9996\u9875|\u9996\u9801|\u4e3b\u9875|\u4e3b\u9801|\u4eea\u8868\u76d8|\u5100\u8868\u677f|\u63a7\u5236\u9762\u677f|\u30ed\u30b0\u30a4\u30f3|\u30b5\u30a4\u30f3\u30a4\u30f3|\u30c0\u30c3\u30b7\u30e5\u30dc\u30fc\u30c9|\u30db\u30fc\u30e0|\ub85c\uadf8\uc778|\ub300\uc2dc\ubcf4\ub4dc|\ud648)$/.test(s);
  while (parts.length > 1 && isBoilerplate(parts[0]!)) parts.shift();
  while (parts.length > 1 && isBoilerplate(parts[parts.length - 1]!)) parts.pop();
  const cleaned = parts.join(' - ').trim();
  if (!cleaned || cleaned.length > 80 || isBoilerplate(cleaned) || /^(?:error|404|403|401|untitled)$/i.test(cleaned)) {
    return fallbackHost;
  }
  return cleaned;
}

function extractTitle(body: string): string | undefined {
  return /<title[^>]*>([^<]{1,200})<\/title>/i.exec(body)?.[1]?.trim();
}

function heuristicDetect(parsed: URL): { platform: Platform | null; baseUrl: string; confidence: 'high' | 'medium' | 'low'; reason: string } {
  for (const def of platformDefinitions) {
    const match = def.detect?.matchUrl?.(parsed);
    if (match) {
      return {
        platform: def.id as Platform,
        baseUrl: match.baseUrl,
        confidence: match.confidence,
        reason: match.reason,
      };
    }
  }
  return {
    platform: null,
    baseUrl: extractCandidateSubpathBase(parsed),
    confidence: 'low',
    reason: 'Could not determine the LMS platform from the URL alone.',
  };
}

async function boundedText(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = Math.min(value.byteLength, MAX_PROBE_BYTES - bytes);
      if (take > 0) {
        chunks.push(value.subarray(0, take));
        bytes += take;
      }
      if (bytes >= MAX_PROBE_BYTES) break;
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function safeGet(url: string, fetcher: typeof fetch): Promise<Response | null> {
  try {
    return await fetcher(url, {
      method: 'GET',
      redirect: 'manual',
      credentials: 'omit',
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      headers: { Accept: 'application/json, text/html;q=0.9', 'User-Agent': 'lms-cli-detect' },
    });
  } catch {
    return null;
  }
}

function readCookiesLower(headers: Headers): string {
  const maybeGetSetCookie = (headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
  if (typeof maybeGetSetCookie === 'function') {
    const list = maybeGetSetCookie.call(headers);
    if (list.length) return list.join('; ').toLowerCase();
  }
  return (headers.get('set-cookie') ?? '').toLowerCase();
}

function buildResponseContext(res: Response, body: string, origin: string, candidateBase: string): DetectResponseContext {
  return {
    status: res.status,
    ok: res.ok,
    cookies: readCookiesLower(res.headers),
    location: (res.headers.get('location') ?? '').toLowerCase(),
    headers: res.headers,
    body,
    origin,
    candidateBase,
  };
}

function matchRegisteredRootResponse(ctx: DetectResponseContext): { platform: Platform; baseUrl: string; reason: string } | null {
  for (const def of registeredPlatforms) {
    const matched = def.detect?.matchRootResponse?.(ctx);
    if (matched) {
      const resolvedBase = matched.baseUrl ?? (def.supportsSubpath ? ctx.candidateBase : ctx.origin);
      return { platform: def.id as Platform, baseUrl: resolvedBase, reason: matched.reason };
    }
  }
  return null;
}

/**
 * Inspect any school/course URL pasted by a student, match bundled/custom presets,
 * extract a clean normalized platform base URL, optionally run safe unauthenticated
 * fingerprint probes declared by registered platforms, and suggest display name & timezone.
 */
export async function detectSchoolUrl(
  rawInput: string,
  options: { offline?: boolean; fetcher?: typeof fetch } = {},
): Promise<DetectedSchoolResult> {
  const parsed = parseCandidateUrl(rawInput);
  const fetcher = options.fetcher ?? globalThis.fetch;

  // 1. Check bundled + custom school catalogs first (instant zero-friction match).
  const allPresets = await listPresets();
  for (const preset of allPresets) {
    const entries = Object.entries(preset.profile).filter(
      ([k, v]) => typeof v === 'string' && platformDefinitions.some(d => d.id === k),
    ) as Array<[Platform, string]>;
    const matchedEntry = entries.find(([, base]) => {
      const baseParsed = new URL(base);
      const basePath = baseParsed.pathname.replace(/\/+$/, '');
      return baseParsed.origin === parsed.origin && (!basePath || parsed.pathname === basePath || parsed.pathname.startsWith(`${basePath}/`));
    });
    if (matchedEntry) {
      const presetPlatforms = Object.fromEntries(entries) as Partial<Record<Platform, string>>;
      return {
        ok: true,
        input: rawInput,
        matchedPreset: {
          name: preset.name,
          label: preset.profile.label,
          timezone: preset.profile.timezone,
          platforms: presetPlatforms,
        },
        platform: matchedEntry[0],
        baseUrl: matchedEntry[1],
        origin: parsed.origin,
        suggestedLabel: preset.profile.label,
        suggestedTimezone: preset.profile.timezone,
        timezoneSource: 'preset',
        confidence: 'high',
        reason: `Matched school preset "${preset.name}" (${preset.profile.label}).`,
        probed: false,
        platforms: presetPlatforms,
      };
    }
  }

  // 2. Offline URL/path heuristic detection via platform registry
  const guess = heuristicDetect(parsed);
  let platform: Platform | null = guess.platform;
  let baseUrl = guess.baseUrl;
  let confidence = guess.confidence;
  let reason = guess.reason;
  let discoveredTitle: string | undefined;
  let probed = false;

  // 3. Safe unauthenticated public fingerprint probes (never send credentials or follow redirects)
  if (!options.offline && (platform === null || confidence !== 'high')) {
    probed = true;
    const candidateBase = baseUrl;
    const rootUrls = candidateBase !== parsed.origin ? [`${candidateBase}/`, `${parsed.origin}/`] : [`${parsed.origin}/`];
    for (const rootUrl of rootUrls) {
      const rootRes = await safeGet(rootUrl, fetcher);
      if (!rootRes) continue;
      const rootBody = await boundedText(rootRes);
      const title = extractTitle(rootBody);
      if (title && !discoveredTitle) discoveredTitle = title;
      const ctx = buildResponseContext(rootRes, rootBody, parsed.origin, candidateBase);
      const matched = matchRegisteredRootResponse(ctx);
      if (matched) {
        platform = matched.platform;
        baseUrl = matched.baseUrl;
        confidence = 'high';
        reason = matched.reason;
        break;
      }
    }

    if (!platform) {
      outer: for (const def of registeredPlatforms) {
        for (const probe of def.detect?.probes ?? []) {
          const prefix = probe.relativeToBase && def.supportsSubpath ? candidateBase : parsed.origin;
          const res = await safeGet(`${prefix}${probe.path}`, fetcher);
          if (!res) continue;
          const body = await boundedText(res);
          const title = extractTitle(body);
          if (title && !discoveredTitle) discoveredTitle = title;
          const ctx = buildResponseContext(res, body, parsed.origin, candidateBase);
          const matched = probe.match(ctx);
          if (matched) {
            platform = def.id as Platform;
            baseUrl = matched.baseUrl ?? (def.supportsSubpath ? candidateBase : parsed.origin);
            confidence = 'high';
            reason = matched.reason;
            break outer;
          }
        }
      }
    }
  }

  // Ensure final baseUrl adheres strictly to the detected platform's subpath rules.
  const finalBaseUrl = platform
    ? normalizePlatformUrl(baseUrl, Boolean(platformDefinitions.find(d => d.id === platform)?.supportsSubpath))
    : parsed.origin;
  const tz = suggestTimezoneForHost(parsed.hostname);
  const suggestedLabel = sanitizeSiteTitle(discoveredTitle, parsed.hostname);

  return {
    ok: true,
    input: rawInput,
    platform,
    baseUrl: finalBaseUrl,
    origin: parsed.origin,
    suggestedLabel,
    suggestedTimezone: tz.timezone,
    timezoneSource: tz.source,
    confidence,
    reason,
    probed,
    platforms: platform ? ({ [platform]: finalBaseUrl } as Partial<Record<Platform, string>>) : {},
  };
}
