import { z } from 'zod';

const RESERVED_SUBPATH_SEGMENTS = new Set([
  'login', 'logout', 'auth', 'sso', 'saml', 'adfs', 'oidc', 'oauth',
  'my', 'course', 'courses', 'mod', 'admin', 'webservice', 'lib', 'api',
  'learn', 'webapps', 'ultra', 'files', 'user', 'users', 'calendar', 'grade', 'grades',
  'blocks', 'local', 'theme', 'enrol', 'message', 'report', 'pluginfile.php', 'draftfile.php',
]);

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
const PAGE_FILE_SEGMENT = /\.(?:php|html?|aspx?|jsp|cgi|cfm)$/i;

/**
 * Normalize and validate an HTTPS platform base URL.
 * When allowSubpath is false, only the root HTTPS origin is accepted.
 * When allowSubpath is true, a clean 1–3 segment deployment prefix (e.g. /moodle)
 * is also accepted while rejecting login/course leaf paths and traversal patterns.
 */
export function normalizePlatformUrl(input: string, allowSubpath = false): string {
  const trimmedInput = input.trim();
  if (!trimmedInput || /[\u0000-\u001f\u007f\\]/.test(trimmedInput)) {
    throw new Error('Invalid control characters or backslashes in URL.');
  }
  const u = new URL(trimmedInput);
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash) {
    throw new Error('Use an HTTPS URL with no query string, fragment, or embedded credentials.');
  }
  if (!allowSubpath) {
    if (u.pathname !== '/') {
      throw new Error('Use an HTTPS origin only, with no path, query, or credentials.');
    }
    return u.origin;
  }

  // Inspect raw path before URL normalization can collapse traversal segments.
  const schemeEnd = trimmedInput.indexOf('://');
  const afterHost = trimmedInput.slice(schemeEnd + 3);
  const slashIdx = afterHost.indexOf('/');
  const rawPath = slashIdx >= 0 ? afterHost.slice(slashIdx) : '/';
  if (/(?:^|\/)\.\.?(?:\/|$)|%2e|%2f|\/\//i.test(rawPath)) {
    throw new Error('Subpath must not contain traversal, encoded slashes, or empty segments.');
  }

  const normalizedPath = u.pathname.replace(/\/+$/, '');
  if (!normalizedPath) return u.origin;
  if (normalizedPath.length > 128) {
    throw new Error('Subpath is too long.');
  }
  const segments = normalizedPath.slice(1).split('/');
  if (segments.length > 3 || segments.some(seg => !SAFE_SEGMENT.test(seg) || PAGE_FILE_SEGMENT.test(seg))) {
    throw new Error('Subpath must be 1–3 simple path segments (for example, /moodle or /portal/lms).');
  }
  if (segments.some(seg => RESERVED_SUBPATH_SEGMENTS.has(seg.toLowerCase()))) {
    throw new Error('Use the platform root URL, not a login, course, or API path.');
  }
  return `${u.origin}${normalizedPath}`;
}

/**
 * Extract a clean normalized deployment base URL (origin + optional 1–3 segment subpath)
 * from any pasted course/dashboard/login URL on a subpath-capable platform.
 */
export function extractCandidateSubpathBase(parsed: URL): string {
  const segments = parsed.pathname.split('/').filter(Boolean);
  const kept: string[] = [];
  for (const seg of segments) {
    if (RESERVED_SUBPATH_SEGMENTS.has(seg.toLowerCase()) || PAGE_FILE_SEGMENT.test(seg) || !SAFE_SEGMENT.test(seg)) break;
    kept.push(seg);
    if (kept.length >= 3) break;
  }
  if (!kept.length) return parsed.origin;
  try {
    return normalizePlatformUrl(`${parsed.origin}/${kept.join('/')}`, true);
  } catch {
    return parsed.origin;
  }
}

/** Strict HTTPS root origin schema (preserves v0.x behavior). */
export const Origin = z.string().transform((s, ctx) => {
  try {
    return normalizePlatformUrl(s, false);
  } catch {
    ctx.addIssue({ code: 'custom', message: 'Use an HTTPS origin only, with no path, query, or credentials.' });
    return z.NEVER;
  }
});

/** Build a Zod URL schema tailored to a platform's subpath policy. */
export function platformUrlSchema(allowSubpath = false) {
  if (!allowSubpath) return Origin;
  return z.string().transform((s, ctx) => {
    try {
      return normalizePlatformUrl(s, true);
    } catch {
      ctx.addIssue({
        code: 'custom',
        message: 'Use an HTTPS origin (or clean deployment subpath like https://school.edu/moodle) with no login path, query, or credentials.',
      });
      return z.NEVER;
    }
  });
}

/** Return the normalized path prefix of a configured base URL ('' for root, '/moodle' for subpath). */
export function basePathOf(baseUrl: string): string {
  const path = new URL(baseUrl).pathname.replace(/\/+$/, '');
  return path;
}

/** Build the full HTTPS probe URL combining a configured base URL (root or subpath) and platform probePath. */
export function probeUrlFor(baseUrl: string, probePath: string): string {
  return `${baseUrl.replace(/\/+$/, '')}${probePath}`;
}

/** Check whether a live browser URL belongs to the configured platform HTTPS origin and subpath prefix. */
export function matchesBaseUrl(candidateUrl: string, configuredBaseUrl: string): boolean {
  try {
    const candidate = new URL(candidateUrl);
    const base = new URL(configuredBaseUrl);
    if (candidate.protocol !== 'https:' || candidate.username || candidate.password) return false;
    if (candidate.origin !== base.origin) return false;
    const prefix = base.pathname.replace(/\/+$/, '');
    if (!prefix) return true;
    return candidate.pathname === prefix || candidate.pathname.startsWith(`${prefix}/`);
  } catch {
    return false;
  }
}
