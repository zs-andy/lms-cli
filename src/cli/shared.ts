import type { Command } from 'commander';
import { Platform, platforms, type Profile } from '../config.js';
import { LmsError } from '../errors.js';
import { finishLogin, startLogin } from '../auth/launch.js';
import { platformDefinitions, platformIds, platformSupportsCookieLogin } from '../platforms/registry.js';

export interface CliContext {
  program: Command;
  profileId: () => string | undefined;
  isStructuredOutput: () => boolean;
  out: (value: any) => void;
}

export const collect = (value: string, prev: string[]) => [...prev, value];

export function parseJsonObject(value: string): Record<string, unknown> {
  try {
    const data = JSON.parse(value);
    if (!data || Array.isArray(data) || typeof data !== 'object') throw new Error();
    return data as Record<string, unknown>;
  } catch {
    throw new LmsError('BAD_INPUT', 'Expected a JSON object.');
  }
}

export async function readStdinBounded(maxBytes: number, label: string): Promise<string> {
  if (process.stdin.isTTY) throw new LmsError('BAD_INPUT', `Pipe ${label} via stdin; do not pass it interactively.`);
  let value = '';
  for await (const chunk of process.stdin) {
    value += chunk;
    if (Buffer.byteLength(value, 'utf8') > maxBytes) {
      throw new LmsError('BAD_INPUT', `${label} exceeds maximum allowed size.`);
    }
  }
  return value;
}

export async function runWithOptionalAutoLogin<T>(
  p: Profile,
  autoLogin: boolean,
  neededPlatforms: Platform[],
  run: () => Promise<T>,
  extractAuthMissing: (result: T) => Platform[],
): Promise<T> {
  const result = await run();
  if (!autoLogin) return result;
  const missing = extractAuthMissing(result).filter(pl => neededPlatforms.includes(pl) && platformSupportsCookieLogin(pl));
  if (!missing.length) return result;
  process.stderr.write(`Sign-in required for ${p.label} (${missing.join(', ')}); opening authorization window...\n`);
  const allCookie = platforms(p).filter(platformSupportsCookieLogin);
  for (const target of missing.length === allCookie.length ? [undefined] : missing) {
    const job = startLogin(p, target);
    const state = await finishLogin(job.id);
    if (state !== 'finished') return result;
  }
  return run();
}

export function parseCourseArg(raw: string, type: 'number' | 'string', platform: string): number | string {
  if (type !== 'number') return raw;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new LmsError('BAD_INPUT', `--course must be a positive integer for ${platform}.`);
  }
  return n;
}

export function pickTargetPlatform(p: Profile, explicit?: string): Platform {
  if (explicit) return Platform.parse(explicit);
  const configured = platforms(p);
  if (configured.length === 1) return configured[0]!;
  throw new LmsError('BAD_INPUT', `Multiple platforms are configured (${configured.join(', ')}); pass --platform <name>.`);
}

export function schoolOptions(command: Command): Command {
  command
    .option('--label <name>', 'School/account display name')
    .option('--timezone <zone>', 'School IANA timezone, e.g. Europe/London');
  for (const { id, label, supportsSubpath } of platformDefinitions) {
    command.option(
      `--${id} <origin>`,
      supportsSubpath
        ? `${label} HTTPS origin or deployment subpath (e.g. https://school.edu/${id}), without login/course paths`
        : `${label} HTTPS origin, without a login/course path`,
    );
  }
  return command;
}

export { platformIds };
