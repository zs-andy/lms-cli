import { isIP } from 'node:net';
import type { DirectoryMatch } from '../types.js';

export const CANVAS_DIRECTORY = 'https://canvas.instructure.com/api/v1/accounts/search';
const unsafeText = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
const MAX_BYTES = 256 * 1024;

/** Directory results are untrusted suggestions, never requests or login instructions. */
export function directoryOrigin(domain: unknown): string | undefined {
  if (typeof domain !== 'string' || !domain || domain.length > 253 || unsafeText.test(domain) || /[\s\\/@?#:]/u.test(domain)) return;
  try {
    const url = new URL(`https://${domain}`);
    const host = url.hostname;
    if (isIP(host) || !host.includes('.') || /\.(localhost|local|internal|invalid|test)$/.test(host)) return;
    if (host.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label) || label.length > 63)) return;
    return url.origin;
  } catch { return; }
}

async function readDirectory(response: Response): Promise<unknown> {
  if (!response.ok || !/^application\/(?:[\w.-]+\+)?json\b/i.test(response.headers.get('content-type') ?? '') || !response.body) throw new Error('Directory unavailable');
  if (Number(response.headers.get('content-length')) > MAX_BYTES) { await response.body.cancel(); throw new Error('Directory response too large'); }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = []; let bytes = 0;
  try {
    for (;;) {
      const part = await reader.read(); if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > MAX_BYTES) throw new Error('Directory response too large');
      chunks.push(part.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

/** Query Instructure's public Canvas Account Domain Lookups without credentials or redirects. */
export async function searchCanvasDirectory(query: string, fetcher: typeof fetch = fetch): Promise<DirectoryMatch[]> {
  const url = new URL(CANVAS_DIRECTORY);
  url.searchParams.set(directoryOrigin(query) ? 'domain' : 'name', query);
  // Never attach saved school credentials, follow redirects, or probe returned domains.
  const response = await fetcher(url, {
    redirect: 'error',
    credentials: 'omit',
    signal: AbortSignal.timeout(5000),
    headers: { Accept: 'application/json', 'User-Agent': 'lms-cli-school-search' },
  });
  const data = await readDirectory(response);
  if (!Array.isArray(data)) throw new Error('Invalid directory response');
  const seen = new Set<string>();
  const matches: Array<{ id: string; name: string; url: string }> = [];
  for (const row of data.slice(0, 100)) {
    if (!row || typeof row !== 'object' || typeof (row as any).name !== 'string' || unsafeText.test((row as any).name)) continue;
    const name = (row as any).name.trim();
    const origin = directoryOrigin((row as any).domain);
    if (!name || name.length > 100 || !origin || seen.has(origin)) continue;
    seen.add(origin);
    // A domain can have several SSO providers; the school login page selects the provider.
    matches.push({ id: `canvas:${new URL(origin).hostname}`, name, url: origin });
    if (seen.size >= 20) break;
  }
  return matches;
}
