import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  buildAuthorizationUrl,
  exchangeOAuthCode,
  generateOAuthState,
  generatePkcePair,
  OAuthTokenPayloadSchema,
  refreshOAuthToken,
  runOAuthPkceLogin,
  startLoopbackCallback,
} from '../src/auth/oauth.js';
import { ProfileSchema } from '../src/config.js';
import { LmsError } from '../src/errors.js';
import { runtime as canvasRuntime } from '../src/platforms/canvas/runtime.js';
import { createRegistry, platformDefinitions } from '../src/platforms/registry.js';
import { example } from '../src/platforms/_template/index.js';
import type { PlatformDefinition } from '../src/platforms/types.js';

test('generatePkcePair follows RFC 7636 S256 and buildAuthorizationUrl enforces HTTPS', () => {
  const pair = generatePkcePair();
  assert.equal(pair.method, 'S256');
  assert(pair.codeVerifier.length >= 43);
  const recomputed = createHash('sha256').update(pair.codeVerifier).digest('base64url');
  assert.equal(pair.codeChallenge, recomputed);

  const authUrl = buildAuthorizationUrl({
    authorizationEndpoint: 'https://canvas.school.edu/login/oauth2/auth',
    clientId: 'client-123',
    redirectUri: 'http://127.0.0.1:43210/oauth/callback',
    scopes: ['read:profile', 'read:courses'],
    state: 'state-xyz',
    codeChallenge: pair.codeChallenge,
    extraAuthParams: { prompt: 'consent' },
  });
  const parsed = new URL(authUrl);
  assert.equal(parsed.origin, 'https://canvas.school.edu');
  assert.equal(parsed.searchParams.get('response_type'), 'code');
  assert.equal(parsed.searchParams.get('code_challenge'), pair.codeChallenge);
  assert.equal(parsed.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(parsed.searchParams.get('prompt'), 'consent');

  assert.throws(() => buildAuthorizationUrl({
    authorizationEndpoint: 'http://insecure.school.edu/oauth',
    clientId: 'c',
    redirectUri: 'http://127.0.0.1:1/cb',
    scopes: ['read'],
    state: 's',
    codeChallenge: 'ch',
  }), (e: LmsError) => e.code === 'BAD_INPUT');
});

test('loopback callback binds to 127.0.0.1, rejects bad paths/methods/state/errors without XSS, and resolves valid code', async () => {
  // 1. State mismatch fails closed
  const badStateCb = await startLoopbackCallback({ expectedState: 'expected-state', timeoutMs: 5000 });
  const badStateRejected = assert.rejects(badStateCb.waitForCode, (e: LmsError) => e.code === 'OAUTH_STATE_MISMATCH');
  const badRes = await fetch(`${badStateCb.redirectUri}?code=abc&state=wrong-state`);
  assert.equal(badRes.status, 400);
  await badStateRejected;

  // 2. OAuth error returns safe static HTML (never reflects attacker script!)
  const errCb = await startLoopbackCallback({ expectedState: 's2', timeoutMs: 5000 });
  const errRejected = assert.rejects(errCb.waitForCode, (e: LmsError) => e.code === 'AUTH_CANCELLED');
  const errRes = await fetch(`${errCb.redirectUri}?error=%3Cscript%3Ealert(1)%3C/script%3E&state=s2`);
  assert.equal(errRes.status, 400);
  const errHtml = await errRes.text();
  assert.equal(errHtml.includes('<script>'), false);
  assert.equal(errRes.headers.get('content-security-policy'), "default-src 'none'");
  await errRejected;

  // 3. Wrong path / method rejected before valid callback succeeds
  const okCb = await startLoopbackCallback({ expectedState: generateOAuthState(), timeoutMs: 5000 });
  const cancelledRejected = assert.rejects(okCb.waitForCode, (e: LmsError) => e.code === 'AUTH_CANCELLED');
  const baseUrl = new URL(okCb.redirectUri);
  assert.equal(baseUrl.hostname, '127.0.0.1');
  assert.equal((await fetch(`http://127.0.0.1:${baseUrl.port}/wrong`)).status, 404);
  assert.equal((await fetch(okCb.redirectUri, { method: 'POST' })).status, 405);
  await okCb.close();
  await cancelledRejected;
});

test('runOAuthPkceLogin completes full PKCE loopback flow, exchanges token, and respects write-scope gating', async () => {
  const profile = ProfileSchema.parse({
    id: 'oauth-uni',
    label: 'OAuth Uni',
    timezone: 'UTC',
    canvas: 'https://canvas.oauth.edu',
    blackboard: 'https://learn.oauth.edu',
  });

  // Platform without oauth mode rejected
  await assert.rejects(
    runOAuthPkceLogin({ profile, platform: 'blackboard', clientId: 'c1', noBrowser: true }),
    (e: LmsError) => e.code === 'UNSUPPORTED_PLATFORM',
  );

  // Requesting write scopes on readonly profile rejected
  await assert.rejects(
    runOAuthPkceLogin({ profile, platform: 'canvas', clientId: 'c1', includeWriteScopes: true, noBrowser: true }),
    (e: LmsError) => e.code === 'WRITES_DISABLED',
  );

  // Full PKCE round-trip
  let capturedVerifier = '';
  let capturedChallenge = '';
  let validatedCandidate: any;

  const result = await runOAuthPkceLogin({
    profile,
    platform: 'canvas',
    clientId: 'dev-key-42',
    noBrowser: true,
    timeoutMs: 5000,
    onAuthorizationUrl: url => {
      const parsed = new URL(url);
      capturedChallenge = parsed.searchParams.get('code_challenge')!;
      const redirectUri = parsed.searchParams.get('redirect_uri')!;
      const state = parsed.searchParams.get('state')!;
      // Simulate the browser completing school login and redirecting back to 127.0.0.1
      void fetch(`${redirectUri}?code=synthetic-auth-code&state=${encodeURIComponent(state)}`);
    },
    fetcher: async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.toString(), 'https://canvas.oauth.edu/login/oauth2/token');
      assert.equal(init?.redirect, 'error');
      assert.equal(init?.credentials, 'omit');
      const params = new URLSearchParams(String(init?.body ?? ''));
      assert.equal(params.get('grant_type'), 'authorization_code');
      assert.equal(params.get('code'), 'synthetic-auth-code');
      assert.equal(params.get('client_id'), 'dev-key-42');
      capturedVerifier = params.get('code_verifier')!;
      return Response.json({
        access_token: 'synthetic-access-tok',
        refresh_token: 'synthetic-refresh-tok',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: 'url:GET|/api/v1/courses',
      });
    },
    validate: async (_p, platform, candidate) => {
      validatedCandidate = candidate;
      return { ok: true, platform, validatedAt: '2026-12-01T15:00:00Z' };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.authMode, 'oauth');
  assert.equal(result.hasRefreshToken, true);
  assert.equal(createHash('sha256').update(capturedVerifier).digest('base64url'), capturedChallenge);
  assert.equal(validatedCandidate.kind, 'oauth');
  const stored = OAuthTokenPayloadSchema.parse(JSON.parse(validatedCandidate.value));
  assert.equal(stored.accessToken, 'synthetic-access-tok');
});

test('Canvas runtime installs OAuth tokens, rejects mismatched tokenEndpoint origins, and auto-refreshes expiring tokens', async t => {
  const prevTok = process.env.CANVAS_API_TOKEN;
  t.after(() => {
    if (prevTok === undefined) delete process.env.CANVAS_API_TOKEN;
    else process.env.CANVAS_API_TOKEN = prevTok;
  });

  const ctx = { profileId: 'oauth-uni', origin: 'https://canvas.oauth.edu', stateHome: '/tmp/unused' };

  // Mismatched tokenEndpoint origin is refused
  const evilPayload = OAuthTokenPayloadSchema.parse({
    version: 1,
    tokenType: 'Bearer',
    accessToken: 'old',
    clientId: 'c1',
    tokenEndpoint: 'https://evil.example/token',
  });
  await assert.rejects(
    canvasRuntime.install(ctx, { kind: 'oauth', value: JSON.stringify(evilPayload), validatedAt: '2026-12-01T00:00:00Z' }, async () => {}),
    /origin mismatch/i,
  );

  // Near-expiry token triggers refresh and calls persist()
  const expiring = OAuthTokenPayloadSchema.parse({
    version: 1,
    tokenType: 'Bearer',
    accessToken: 'stale-access',
    refreshToken: 'refresh-1',
    expiresAt: new Date(Date.now() + 5_000).toISOString(),
    clientId: 'c1',
    tokenEndpoint: 'https://canvas.oauth.edu/login/oauth2/token',
  });
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    access_token: 'fresh-access-tok',
    refresh_token: 'refresh-2',
    expires_in: 3600,
  }));
  let persistedValue: string | undefined;
  await canvasRuntime.install(
    ctx,
    { kind: 'oauth', value: JSON.stringify(expiring), validatedAt: '2026-12-01T00:00:00Z' },
    async updated => { persistedValue = updated.value; },
  );
  assert.equal(process.env.CANVAS_API_TOKEN, 'fresh-access-tok');
  assert.equal(JSON.parse(persistedValue!).refreshToken, 'refresh-2');

  // Standalone exchangeOAuthCode and refreshOAuthToken reject HTTP failures
  await assert.rejects(
    exchangeOAuthCode({
      tokenEndpoint: 'https://canvas.oauth.edu/login/oauth2/token',
      clientId: 'c1',
      code: 'x',
      redirectUri: 'http://127.0.0.1:9/cb',
      codeVerifier: 'v',
      fetcher: async () => new Response('unauthorized', { status: 401 }),
    }),
    (e: LmsError) => e.code === 'OAUTH_EXCHANGE_FAILED',
  );
  await assert.rejects(
    refreshOAuthToken({ ...expiring, refreshToken: undefined }),
    (e: LmsError) => e.code === 'AUTH_REQUIRED',
  );
});

test('registry fails closed on invalid oauth, download.mcpFields, or online-directory definitions', () => {
  const invalid: PlatformDefinition[] = [
    // oauth in authModes without oauth capability
    { ...example, authModes: ['cookie', 'oauth'] },
    // oauth capability with http endpoint
    {
      ...example,
      authModes: ['oauth'],
      oauth: {
        resolveEndpoints: () => ({ authorizationEndpoint: 'http://bad.edu/auth', tokenEndpoint: 'https://ok.edu/token' }),
        defaultScopes: ['read'],
      },
    },
    // download.mcpFields claiming a reserved or already-used field name
    {
      ...example,
      localFileTools: ['example_download'],
      download: {
        tool: 'example_download',
        note: 'bad field',
        buildCliArgs: () => ({}),
        mcpFields: { file_id: {} },
        buildMcpArgs: () => ({}),
      },
    },
    // online-directory without searchOnline callback
    {
      ...example,
      discovery: { mode: 'online-directory', sourceId: 'example-dir', note: 'missing searchOnline' },
    },
  ];
  for (const def of invalid) {
    assert.throws(() => createRegistry([...platformDefinitions, def]), /Invalid platform/);
  }
});
