import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { spawn } from 'node:child_process';
import { z } from 'zod';
import { effectiveWriteMode, type Platform, type Profile } from '../config.js';
import { LmsError } from '../errors.js';
import { getPlatform, platformAuthModes } from '../platforms/registry.js';
import { vault, type Secret, type Vault } from '../vault.js';
import { oauthCallbackHTML, resolveAcceptLanguageLocale, resolveUiLocale, type AuthUiLocale } from './ui.js';
import { readSavedUiLocale } from './ui-prefs.js';
import { validateInWorker } from './validate.js';

const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;
const DEFAULT_OAUTH_TIMEOUT_MS = 5 * 60_000;

export const OAuthTokenPayloadSchema = z.object({
  version: z.literal(1),
  tokenType: z.string().trim().min(1).default('Bearer'),
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1).optional(),
  expiresAt: z.string().datetime().optional(),
  scope: z.string().optional(),
  clientId: z.string().min(1),
  tokenEndpoint: z.string().url().refine(u => {
    try {
      const parsed = new URL(u);
      return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
    } catch { return false; }
  }, 'Token endpoint must be an HTTPS URL without embedded credentials'),
}).strict();
export type OAuthTokenPayload = z.infer<typeof OAuthTokenPayloadSchema>;

export interface PkcePair {
  codeVerifier: string;
  codeChallenge: string;
  method: 'S256';
}

/** Generate an RFC 7636 PKCE verifier/challenge pair using SHA-256. */
export function generatePkcePair(): PkcePair {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge, method: 'S256' };
}

export function generateOAuthState(): string {
  return randomBytes(24).toString('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function assertHttpsEndpoint(rawUrl: string, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new LmsError('BAD_INPUT', `Invalid OAuth ${label} URL.`);
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new LmsError('BAD_INPUT', `OAuth ${label} must be an HTTPS URL without credentials.`);
  }
  return parsed;
}

export function buildAuthorizationUrl(params: {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  scopes: readonly string[];
  state: string;
  codeChallenge: string;
  extraAuthParams?: Readonly<Record<string, string>>;
}): string {
  const url = assertHttpsEndpoint(params.authorizationEndpoint, 'authorization endpoint');
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', params.clientId);
  url.searchParams.set('redirect_uri', params.redirectUri);
  url.searchParams.set('scope', params.scopes.join(' '));
  url.searchParams.set('state', params.state);
  url.searchParams.set('code_challenge', params.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  for (const [k, v] of Object.entries(params.extraAuthParams ?? {})) {
    if (!url.searchParams.has(k)) url.searchParams.set(k, v);
  }
  return url.toString();
}

async function readBoundedJson(response: Response): Promise<Record<string, unknown>> {
  const declared = Number(response.headers.get('content-length') ?? '');
  if (Number.isFinite(declared) && declared > MAX_TOKEN_RESPONSE_BYTES) {
    await response.body?.cancel().catch(() => {});
    throw new Error('Token response too large');
  }
  if (!response.body) throw new Error('Empty token response');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_TOKEN_RESPONSE_BYTES) throw new Error('Token response too large');
      chunks.push(value);
    }
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Token response not object');
    return parsed as Record<string, unknown>;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function parseTokenResponse(
  data: Record<string, unknown>,
  clientId: string,
  tokenEndpoint: string,
  fallbackRefreshToken?: string,
): OAuthTokenPayload {
  const accessToken = typeof data.access_token === 'string' ? data.access_token.trim() : '';
  if (!accessToken) {
    throw new LmsError('OAUTH_EXCHANGE_FAILED', 'OAuth token endpoint did not return an access_token.');
  }
  const refreshToken = typeof data.refresh_token === 'string' && data.refresh_token.trim()
    ? data.refresh_token.trim()
    : fallbackRefreshToken;
  const expiresIn = typeof data.expires_in === 'number' && Number.isFinite(data.expires_in) && data.expires_in > 0
    ? data.expires_in
    : typeof data.expires_in === 'string' && /^\d+$/.test(data.expires_in) && Number(data.expires_in) > 0
      ? Number(data.expires_in)
      : undefined;
  const expiresAt = expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : undefined;
  const tokenType = typeof data.token_type === 'string' && data.token_type.trim() ? data.token_type.trim() : 'Bearer';
  const scope = typeof data.scope === 'string' && data.scope.trim() ? data.scope.trim() : undefined;
  return OAuthTokenPayloadSchema.parse({
    version: 1,
    tokenType,
    accessToken,
    ...(refreshToken ? { refreshToken } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(scope ? { scope } : {}),
    clientId,
    tokenEndpoint,
  });
}

/** Exchange an authorization code + PKCE verifier for an OAuth token payload over HTTPS (no redirects). */
export async function exchangeOAuthCode(params: {
  tokenEndpoint: string;
  clientId: string;
  clientSecret?: string;
  code: string;
  redirectUri: string;
  codeVerifier: string;
  fetcher?: typeof fetch;
}): Promise<OAuthTokenPayload> {
  const endpoint = assertHttpsEndpoint(params.tokenEndpoint, 'token endpoint');
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: params.code,
    redirect_uri: params.redirectUri,
    client_id: params.clientId,
    code_verifier: params.codeVerifier,
  });
  if (params.clientSecret) body.set('client_secret', params.clientSecret);

  const fetcher = params.fetcher ?? globalThis.fetch;
  let response: Response;
  try {
    response = await fetcher(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        Accept: 'application/json',
      },
      body: body.toString(),
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new LmsError('OAUTH_EXCHANGE_FAILED', 'Could not reach the OAuth token endpoint.');
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new LmsError('OAUTH_EXCHANGE_FAILED', `OAuth token exchange failed (HTTP ${response.status}).`);
  }

  let data: Record<string, unknown>;
  try {
    data = await readBoundedJson(response);
  } catch {
    throw new LmsError('OAUTH_EXCHANGE_FAILED', 'OAuth token endpoint returned an invalid response.');
  }
  return parseTokenResponse(data, params.clientId, endpoint.toString());
}

/** Refresh an expired OAuth access token using its stored refresh_token. */
export async function refreshOAuthToken(
  payload: OAuthTokenPayload,
  fetcher: typeof fetch = globalThis.fetch,
): Promise<OAuthTokenPayload> {
  if (!payload.refreshToken) {
    throw new LmsError('AUTH_REQUIRED', 'OAuth session expired and has no refresh token.');
  }
  const endpoint = assertHttpsEndpoint(payload.tokenEndpoint, 'token endpoint');
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: payload.refreshToken,
    client_id: payload.clientId,
  });

  let response: Response;
  try {
    response = await fetcher(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        Accept: 'application/json',
      },
      body: body.toString(),
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new LmsError('OAUTH_REFRESH_FAILED', 'Could not reach the OAuth token endpoint to refresh the session.');
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new LmsError('AUTH_REQUIRED', `OAuth token refresh was rejected (HTTP ${response.status}).`);
  }

  let data: Record<string, unknown>;
  try {
    data = await readBoundedJson(response);
  } catch {
    throw new LmsError('OAUTH_REFRESH_FAILED', 'OAuth token refresh returned an invalid response.');
  }
  return parseTokenResponse(data, payload.clientId, endpoint.toString(), payload.refreshToken);
}

const STATIC_HTML_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Content-Security-Policy': "default-src 'none'",
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

export interface LoopbackCallbackServer {
  redirectUri: string;
  waitForCode: Promise<string>;
  close: () => Promise<void>;
}

/**
 * Start an RFC 8252 ephemeral loopback HTTP callback listener bound strictly to 127.0.0.1.
 * Validates exact callback path and constant-time OAuth `state`, and closes immediately after one attempt.
 */
export async function startLoopbackCallback(options: {
  callbackPath?: string;
  expectedState: string;
  timeoutMs?: number;
  locale?: string;
}): Promise<LoopbackCallbackServer> {
  const callbackPath = options.callbackPath ?? '/oauth/callback';
  const timeoutMs = options.timeoutMs ?? DEFAULT_OAUTH_TIMEOUT_MS;
  const explicitLocale = options.locale?.trim() || process.env.LMS_LOCALE?.trim();
  const savedLocale = explicitLocale ? undefined : await readSavedUiLocale();
  const fallbackLocale = resolveUiLocale(
    explicitLocale
    || savedLocale
    || process.env.LC_ALL
    || process.env.LC_MESSAGES
    || process.env.LANG
    || Intl.DateTimeFormat().resolvedOptions().locale,
  );
  const requestLocale = (req: IncomingMessage): AuthUiLocale => {
    if (explicitLocale) return resolveUiLocale(explicitLocale);
    if (savedLocale) return savedLocale;
    const rawAccept = req.headers['accept-language'];
    const acceptHeader = Array.isArray(rawAccept) ? rawAccept.join(',') : rawAccept;
    return resolveAcceptLanguageLocale(acceptHeader) ?? fallbackLocale;
  };

  let resolveCode!: (code: string) => void;
  let rejectCode!: (error: Error) => void;
  let settled = false;
  let server: Server;

  const finish = (err: Error | null, code?: string) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    server.close();
    if (err) rejectCode(err);
    else resolveCode(code!);
  };

  const waitForCode = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });

  server = createServer((req, res) => {
    const locale = requestLocale(req);
    if (req.method !== 'GET' || !req.url) {
      res.writeHead(405, STATIC_HTML_HEADERS);
      res.end(oauthCallbackHTML(locale, 'methodNotAllowed'));
      return;
    }
    const parsed = new URL(req.url, 'http://127.0.0.1');
    if (parsed.pathname !== callbackPath) {
      res.writeHead(404, STATIC_HTML_HEADERS);
      res.end(oauthCallbackHTML(locale, 'notFound'));
      return;
    }
    const state = parsed.searchParams.get('state') ?? '';
    if (!state || !safeEqual(state, options.expectedState)) {
      res.writeHead(400, STATIC_HTML_HEADERS);
      res.end(oauthCallbackHTML(locale, 'invalidState'));
      finish(new LmsError('OAUTH_STATE_MISMATCH', 'OAuth callback state did not match the initiated login attempt.'));
      return;
    }
    const oauthError = parsed.searchParams.get('error');
    if (oauthError) {
      res.writeHead(400, STATIC_HTML_HEADERS);
      res.end(oauthCallbackHTML(locale, 'deniedOrCancelled'));
      finish(new LmsError('AUTH_CANCELLED', 'OAuth authorization was denied or cancelled by the user or institution.'));
      return;
    }
    const code = parsed.searchParams.get('code')?.trim() ?? '';
    if (!code || code.length > 4096) {
      res.writeHead(400, STATIC_HTML_HEADERS);
      res.end(oauthCallbackHTML(locale, 'missingCode'));
      finish(new LmsError('AUTH_FAILED', 'OAuth callback did not include a valid authorization code.'));
      return;
    }
    res.writeHead(200, STATIC_HTML_HEADERS);
    res.end(oauthCallbackHTML(locale, 'success'));
    finish(null, code);
  });

  const timer = setTimeout(() => {
    finish(new LmsError('AUTH_TIMEOUT', 'OAuth authorization timed out before receiving a callback.'));
  }, timeoutMs);
  timer.unref?.();

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new LmsError('AUTH_FAILED', 'Could not bind local OAuth callback port.');
  }
  const redirectUri = `http://127.0.0.1:${address.port}${callbackPath}`;

  return {
    redirectUri,
    waitForCode,
    close: async () => {
      if (!settled) finish(new LmsError('AUTH_CANCELLED', 'OAuth authorization cancelled.'));
      else server.close();
    },
  };
}

/** Open an HTTPS URL in the user's default system browser without invoking a shell. */
export function openExternalBrowser(url: string, spawnImpl: typeof spawn = spawn): boolean {
  assertHttpsEndpoint(url, 'browser URL');
  try {
    let command: string;
    let args: string[];
    if (process.platform === 'darwin') {
      command = '/usr/bin/open';
      args = [url];
    } else if (process.platform === 'win32') {
      command = 'rundll32.exe';
      args = ['url.dll,FileProtocolHandler', url];
    } else {
      command = 'xdg-open';
      args = [url];
    }
    const child = spawnImpl(command, args, { stdio: 'ignore', detached: true, shell: false });
    child.unref?.();
    return true;
  } catch {
    return false;
  }
}

export async function runOAuthPkceLogin(options: {
  profile: Profile;
  platform: Platform;
  clientId?: string;
  clientSecret?: string;
  scopes?: string[];
  includeWriteScopes?: boolean;
  noBrowser?: boolean;
  timeoutMs?: number;
  fetcher?: typeof fetch;
  openBrowser?: (url: string) => boolean;
  onAuthorizationUrl?: (url: string) => void;
  validate?: typeof validateInWorker;
}) {
  const { profile, platform } = options;
  if (!profile[platform]) {
    throw new LmsError('NOT_CONFIGURED', `${platform} is not configured in profile ${profile.id}.`);
  }
  if (!platformAuthModes(platform).includes('oauth')) {
    throw new LmsError('UNSUPPORTED_PLATFORM', `OAuth 2.0 PKCE is not supported for ${platform}.`);
  }
  const oauth = getPlatform(platform).oauth;
  if (!oauth) {
    throw new LmsError('UNSUPPORTED_PLATFORM', `OAuth 2.0 PKCE is not configured for ${platform}.`);
  }

  const clientId = options.clientId?.trim() || oauth.defaultClientId;
  if (!clientId) {
    throw new LmsError(
      'BAD_INPUT',
      `OAuth 2.0 for ${platform} requires --client-id <id> (registered with your institution).`,
    );
  }

  if (options.includeWriteScopes && effectiveWriteMode(profile, platform) === 'readonly') {
    throw new LmsError(
      'WRITES_DISABLED',
      `Cannot request OAuth write scopes while profile ${profile.id} (${platform}) is readonly.`,
      `Enable writes first via: lms profiles writes ${profile.id} --platform ${platform} --mode draft --yes`,
    );
  }

  const scopes = options.scopes?.length
    ? options.scopes
    : [...oauth.defaultScopes, ...(options.includeWriteScopes ? (oauth.writeScopes ?? []) : [])];

  const endpoints = oauth.resolveEndpoints(profile[platform]!);
  const pkce = generatePkcePair();
  const state = generateOAuthState();
  const callback = await startLoopbackCallback({
    callbackPath: oauth.callbackPath,
    expectedState: state,
    timeoutMs: options.timeoutMs,
  });

  const authorizationUrl = buildAuthorizationUrl({
    authorizationEndpoint: endpoints.authorizationEndpoint,
    clientId,
    redirectUri: callback.redirectUri,
    scopes,
    state,
    codeChallenge: pkce.codeChallenge,
    extraAuthParams: oauth.extraAuthParams,
  });

  try {
    options.onAuthorizationUrl?.(authorizationUrl);
    if (!options.noBrowser) {
      const opened = (options.openBrowser ?? openExternalBrowser)(authorizationUrl);
      if (!opened) {
        process.stderr.write(`Could not open the browser automatically. Open this HTTPS authorization URL manually:\n${authorizationUrl}\n`);
      }
    }
    const code = await callback.waitForCode;
    const payload = await exchangeOAuthCode({
      tokenEndpoint: endpoints.tokenEndpoint,
      clientId,
      clientSecret: options.clientSecret,
      code,
      redirectUri: callback.redirectUri,
      codeVerifier: pkce.codeVerifier,
      fetcher: options.fetcher,
    });
    const validator = options.validate ?? validateInWorker;
    const validated = await validator(profile, platform, {
      kind: 'oauth',
      value: JSON.stringify(payload),
    });
    return {
      ok: true as const,
      profile: profile.id,
      platform,
      authMode: 'oauth' as const,
      validatedAt: validated.validatedAt,
      expiresAt: payload.expiresAt ?? null,
      hasRefreshToken: Boolean(payload.refreshToken),
      scopes,
    };
  } finally {
    await callback.close().catch(() => {});
  }
}

/**
 * Verify that a stored OAuth tokenEndpoint matches the exact HTTPS endpoint declared
 * by the platform's OAuth capability for this school origin. Supports both same-origin
 * IdPs (Canvas) and dedicated cloud OAuth servers declared by future platforms.
 */
export function assertTrustedOAuthTokenEndpoint(platform: Platform, origin: string, tokenEndpoint: string): void {
  const oauth = getPlatform(platform).oauth;
  if (!oauth) throw new LmsError('UNSUPPORTED_PLATFORM', `OAuth 2.0 is not configured for ${platform}.`);
  const expected = new URL(oauth.resolveEndpoints(origin).tokenEndpoint);
  const actual = new URL(tokenEndpoint);
  if (actual.protocol !== 'https:' || actual.username || actual.password) {
    throw new LmsError('AUTH_FAILED', 'OAuth token endpoint must be an HTTPS URL without credentials.');
  }
  if (actual.origin !== expected.origin) {
    throw new LmsError('AUTH_FAILED', 'OAuth token endpoint origin mismatch.');
  }
  if (actual.pathname !== expected.pathname) {
    throw new LmsError('AUTH_FAILED', 'OAuth token endpoint path mismatch.');
  }
}

/**
 * Silently refresh a stored OAuth credential when expired (or within 60 seconds of expiry,
 * or unconditionally on upstream 401 when `force: true`). Rotates the vault generation on
 * success via CAS so long-lived MCP backends automatically recycle the worker with the new token.
 */
export async function tryRefreshStoredOAuth(
  profile: Profile,
  platform: Platform,
  options: { store?: Vault; fetcher?: typeof fetch; force?: boolean; skewMs?: number } = {},
): Promise<{ refreshed: boolean; generation?: string }> {
  const origin = profile[platform];
  if (!origin || !platformAuthModes(platform).includes('oauth')) return { refreshed: false };
  const store = options.store ?? vault;
  let stored: { generation: string; value: Secret } | null;
  try {
    stored = await store.read<Secret>(profile, platform);
  } catch {
    return { refreshed: false };
  }
  if (!stored || stored.value.kind !== 'oauth') return { refreshed: false };
  let payload: OAuthTokenPayload;
  try {
    payload = OAuthTokenPayloadSchema.parse(JSON.parse(stored.value.value));
    assertTrustedOAuthTokenEndpoint(platform, origin, payload.tokenEndpoint);
  } catch {
    return { refreshed: false };
  }
  if (!payload.refreshToken) return { refreshed: false };
  const skewMs = options.skewMs ?? 60_000;
  if (!options.force) {
    if (!payload.expiresAt || Date.parse(payload.expiresAt) - Date.now() >= skewMs) {
      return { refreshed: false };
    }
  }
  try {
    const next = await refreshOAuthToken(payload, options.fetcher);
    const nextGen = await store.write(
      profile,
      platform,
      {
        ...stored.value,
        value: JSON.stringify(next),
        validatedAt: new Date().toISOString(),
      },
      stored.generation,
      { rotateGeneration: true },
    );
    return { refreshed: Boolean(nextGen), ...(nextGen ? { generation: nextGen } : {}) };
  } catch {
    return { refreshed: false };
  }
}
