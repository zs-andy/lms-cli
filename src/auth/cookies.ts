import type { Platform } from '../config.js';
import { getPlatform } from '../platforms/registry.js';
import { basePathOf } from '../url.js';

export interface LoginCookie { name: string; value: string; domain?: string; path?: string; secure?: boolean; expirationDate?: number; }

/** Only explicitly reviewed LMS cookies, valid for the exact configured host/base-path/API path, enter the encrypted API session record. */
export function cookieHeader(platform: Platform, origin: string, cookies: LoginCookie[]): string | null {
  const policy = getPlatform(platform).login;
  if (!policy) return null;
  const parsed = new URL(origin);
  const host = parsed.hostname;
  const basePath = basePathOf(origin);
  const api = `${basePath}${policy.probePath}`;
  const selected = cookies.filter(c => {
    const domain = (c.domain ?? '').replace(/^\./, '');
    const match = host === domain || (c.domain?.startsWith('.') && host.endsWith(`.${domain}`));
    const path = c.path || '/';
    return match && policy.cookieNames.test(c.name) && c.secure && (api === path || api.startsWith(path.endsWith('/') ? path : `${path}/`)) &&
      (!c.expirationDate || c.expirationDate > Date.now() / 1000) && !/[;\r\n]/.test(c.value);
  }).sort((a, b) => (b.path ?? '/').length - (a.path ?? '/').length);
  const unique = selected.filter((c, i) => selected.findIndex(x => x.name === c.name) === i);
  const valid = unique.some(c =>
    policy.sessionCookieNames.includes(c.name) || Boolean(policy.sessionCookiePattern?.test(c.name)),
  );
  return valid ? unique.map(c => `${c.name}=${c.value}`).join('; ') : null;
}

export function allowedNavigation(url: string) {
  try { const u = new URL(url); return u.protocol === 'https:' && !u.username && !u.password; } catch { return false; }
}
