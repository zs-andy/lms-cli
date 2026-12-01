import { OAuthTokenPayloadSchema, refreshOAuthToken } from '../../auth/oauth.js';
import type { PlatformRuntime } from '../types.js';

export const runtime: PlatformRuntime = {
  configure({ origin, writeMode = 'readonly', maxUploadBytes }) {
    process.env.CANVAS_BASE_URL = origin;
    process.env.CANVAS_NO_KEYCHAIN = '1';
    process.env.CANVAS_ALLOW_WRITES = writeMode;
    if (maxUploadBytes !== undefined) {
      process.env.CANVAS_MAX_UPLOAD_BYTES = String(maxUploadBytes);
    }
  },
  async validate(context, candidate) {
    await runtime.install(context, { ...candidate, validatedAt: '' }, async () => {});
    // Every validation uses a fresh worker, so upstream credential caches cannot be stale.
    const { canvasGet } = await import('../../../vendor/canvas/src/canvas.js');
    const me = await canvasGet('/users/self/profile');
    if (!me?.id) throw new Error('Identity probe failed');
    return { ...candidate, validatedAt: new Date().toISOString() };
  },
  async install(context, credential, persist) {
    if (credential?.kind === 'token') {
      process.env.CANVAS_API_TOKEN = credential.value;
    } else if (credential?.kind === 'cookie') {
      process.env.CANVAS_COOKIE = credential.value;
    } else if (credential?.kind === 'oauth') {
      let payload = OAuthTokenPayloadSchema.parse(JSON.parse(credential.value));
      if (new URL(payload.tokenEndpoint).origin !== new URL(context.origin).origin) {
        throw new Error('OAuth token endpoint origin mismatch');
      }
      if (payload.expiresAt && Date.parse(payload.expiresAt) - Date.now() < 60_000 && payload.refreshToken) {
        payload = await refreshOAuthToken(payload);
        await persist({
          ...credential,
          value: JSON.stringify(payload),
          validatedAt: new Date().toISOString(),
        });
      }
      process.env.CANVAS_API_TOKEN = payload.accessToken;
    } else if (credential) {
      throw new Error('Unsupported Canvas credential');
    }
    if (credential?.userAgent) process.env.CANVAS_USER_AGENT = credential.userAgent;
  },
  async serve() { await import('../../../vendor/canvas/src/index.js'); },
};
