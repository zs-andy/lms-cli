import { getProfile, Platform, platforms } from '../config.js';
import { withBackend } from '../backend.js';
import { LmsError } from '../errors.js';
import { authStatus, finishLogin, startLogin } from '../auth/launch.js';
import { runOAuthPkceLogin } from '../auth/oauth.js';
import { validateInWorker } from '../auth/validate.js';
import { LoginStore } from '../auth/preferences.js';
import { vault } from '../vault.js';
import { getPlatform, platformAuthModes, platformDefinitions, platformIds } from '../platforms/registry.js';
import { collect, readStdinBounded, type CliContext } from './shared.js';

export function registerAuthCommands(ctx: CliContext) {
  const { program, profileId, out } = ctx;

  const auth = program.command('auth').description('School authorization for the selected profile');

  auth.command('login')
    .option('--platform <name>', `${platformIds.join(' or ')}; omit for all cookie-capable platforms`)
    .action(async o => {
      const p = await getProfile(profileId());
      const job = startLogin(p, o.platform ? Platform.parse(o.platform) : undefined);
      process.stderr.write(
        job.background
          ? `Attempting background re-authorization for ${p.label} without visible windows; returns cancelled if auto-login consent is missing, MFA is required, or timeout expires.\n`
          : `Opened sign-in window for ${p.label}. Complete school login and MFA to continue.\n`,
      );
      const state = await finishLogin(job.id);
      out({ ok: state === 'finished', state, background: job.background, ...(await authStatus(p)) });
    });

  auth.command('status')
    .option('--live', 'Validate by a live read request instead of stored metadata only')
    .action(async o => {
      if (!o.live) return out(await authStatus(await getProfile(profileId())));
      const result = await withBackend(profileId(), async (b, p) =>
        Promise.all(platforms(p).map(platform => {
          const probe = getPlatform(platform).probes.identity;
          return b.call(p, probe.tool, probe.args, { fresh: true });
        })),
      );
      out({ ok: result.every(r => r.ok), results: result.map(({ platform, ok, error, fetchedAt }) => ({ platform, ok, error, fetchedAt })) });
    });

  const tokenPlatforms = platformDefinitions.filter(def => platformAuthModes(def.id).includes('token')).map(def => def.id);
  auth.command('token')
    .description(`Import an institution-permitted API token over stdin only (${tokenPlatforms.join(', ')})`)
    .option('--platform <name>', `${tokenPlatforms.join(' or ')}`, tokenPlatforms[0])
    .requiredOption('--stdin', 'Read token privately from stdin, not CLI arguments')
    .action(async o => {
      const platform = Platform.parse(o.platform);
      if (!platformAuthModes(platform).includes('token')) {
        throw new LmsError('BAD_INPUT', `Token import is not supported for ${platform}. Supported platforms: ${tokenPlatforms.join(', ')}.`);
      }
      const value = await readStdinBounded(16384, 'token');
      out(await validateInWorker(await getProfile(profileId()), platform, { kind: 'token', value: value.trim() }));
    });

  const oauthPlatforms = platformDefinitions.filter(def => platformAuthModes(def.id).includes('oauth')).map(def => def.id);
  auth.command('oauth')
    .description(`Authorize via OAuth 2.0 PKCE (RFC 7636 + loopback 127.0.0.1 callback) (${oauthPlatforms.join(', ') || 'none'})`)
    .option('--platform <name>', `${oauthPlatforms.join(' or ')}`, oauthPlatforms[0])
    .option('--client-id <id>', 'Registered institutional or native OAuth client_id')
    .option('--client-secret-stdin', 'Read optional confidential client_secret privately from stdin (never CLI args)')
    .option('--scope <scope>', 'Override OAuth scope (repeatable)', collect, [])
    .option('--include-write-scopes', 'Also request platform write scopes (requires profile writes to be opted in first)')
    .option('--no-browser', 'Print the HTTPS authorization URL to stderr instead of opening the system browser')
    .option('--timeout <seconds>', 'Callback wait timeout in seconds (10-900)', '300')
    .action(async o => {
      const platform = Platform.parse(o.platform);
      const p = await getProfile(profileId());
      const clientSecret = o.clientSecretStdin ? (await readStdinBounded(16384, 'OAuth client_secret')).trim() || undefined : undefined;
      const timeoutSec = Number(o.timeout);
      if (!Number.isFinite(timeoutSec) || timeoutSec < 10 || timeoutSec > 900) {
        throw new LmsError('BAD_INPUT', '--timeout must be between 10 and 900 seconds.');
      }
      const result = await runOAuthPkceLogin({
        profile: p,
        platform,
        clientId: o.clientId,
        clientSecret,
        scopes: (o.scope as string[]).length ? (o.scope as string[]) : undefined,
        includeWriteScopes: Boolean(o.includeWriteScopes),
        noBrowser: o.browser === false,
        timeoutMs: Math.round(timeoutSec * 1000),
        onAuthorizationUrl: url => {
          process.stderr.write(
            o.browser === false
              ? `Open this HTTPS OAuth authorization URL in your browser to sign in:\n${url}\n`
              : 'Started OAuth 2.0 PKCE authorization and opened the system browser (loopback callback bound to 127.0.0.1)...\n',
          );
        },
      });
      out(result);
    });

  auth.command('totp')
    .description('Import an institution-provided TOTP seed privately; the seed stays encrypted on this device')
    .requiredOption('--platform <name>', `${platformIds.join(' or ')}`)
    .option('--stdin', 'Read the raw seed or otpauth:// URI from stdin')
    .option('--clear', 'Remove the locally saved TOTP seed')
    .option('--yes', 'Confirm removing the locally saved TOTP seed')
    .action(async o => {
      const platform = Platform.parse(o.platform);
      const p = await getProfile(profileId());
      if (!p[platform]) throw new LmsError('NOT_CONFIGURED', 'That platform is not configured for this profile.');
      const store = new LoginStore();
      if (o.clear) {
        if (!o.yes) throw new LmsError('CONFIRMATION_REQUIRED', 'Pass --yes to remove the locally saved TOTP seed.');
        await store.clearTotp(p, platform);
        return out({ ok: true, profile: p.id, platform, totpConfigured: false });
      }
      if (!o.stdin) throw new LmsError('BAD_INPUT', 'Provide the seed via --stdin; do not pass secrets in shell arguments.');
      const value = await readStdinBounded(4096, 'TOTP seed');
      await store.setTotp(p, platform, value.trim());
      out({
        ok: true,
        profile: p.id,
        platform,
        totpConfigured: true,
        note: 'Used only for automatic verification code fill inside the local school sign-in window; CAPTCHA, push approvals, and cross-origin MFA remain manual.',
      });
    });

  auth.command('logout')
    .requiredOption('--platform <name>', 'Remove authorization for this platform only')
    .requiredOption('--yes', 'Confirm local credential removal; school session is not remotely revoked')
    .action(async o => {
      const p = await getProfile(profileId());
      const platform = Platform.parse(o.platform);
      await vault.remove(p, platform);
      out({ ok: true, profile: p.id, platform, locallySignedOut: true, remoteSessionRevoked: false });
    });
}
