import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import lockfile from 'proper-lockfile';
import { z } from 'zod';
import { LmsError } from './errors.js';
import { platformDefinitions, platformIds } from './platforms/registry.js';
import type { WriteMode } from './platforms/types.js';
import { bundledSchoolCatalog, loadCustomSchoolCatalog } from './school-catalog.js';
import { Origin, platformUrlSchema } from './url.js';

export { Origin, platformUrlSchema };

export const Platform = z.enum(platformIds);
export type Platform = z.infer<typeof Platform>;
export const ProfileId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/);

export const WriteModeSchema = z.enum(['readonly', 'draft', 'standard']);
export const DEFAULT_MAX_UPLOAD_BYTES = 100 * 1024 * 1024; // 100 MiB
export const MAX_ALLOWED_UPLOAD_BYTES = 512 * 1024 * 1024; // 512 MiB

const platformFields = Object.fromEntries(
  platformDefinitions.map(def => [def.id, platformUrlSchema(Boolean(def.supportsSubpath)).optional()]),
) as Record<Platform, z.ZodOptional<typeof Origin>>;

const platformWriteFields = Object.fromEntries(
  platformIds.map(id => [id, WriteModeSchema.optional()]),
) as Record<Platform, z.ZodOptional<typeof WriteModeSchema>>;

export const ProfileWritesSchema = z.object({
  mode: WriteModeSchema.default('readonly'),
  platforms: z.object(platformWriteFields).strict().optional(),
  maxUploadBytes: z.number().int().min(1).max(MAX_ALLOWED_UPLOAD_BYTES).optional(),
}).strict();
export type ProfileWrites = z.infer<typeof ProfileWritesSchema>;

/**
 * Public profile creation fields exposed to MCP `lms_profile_add`.
 * Intentionally excludes `writes` so remote/untrusted prompt context can never
 * create a write-enabled profile; write policy is configured locally via CLI.
 */
export const ProfileFields = {
  id: ProfileId,
  label: z.string().trim().min(1).max(100),
  timezone: z.string().refine(s => { try { new Intl.DateTimeFormat('en', { timeZone: s }); return true; } catch { return false; } }, 'Use an IANA timezone'),
  ...platformFields,
};

export const ProfileSchema = z.object({
  ...ProfileFields,
  writes: ProfileWritesSchema.optional(),
}).strict().refine(p => platformIds.some(id => p[id]), 'Configure at least one platform');
export type Profile = z.infer<typeof ProfileSchema>;

const ConfigSchema = z.object({ version: z.literal(1), active: ProfileId.optional(), profiles: z.array(ProfileSchema) });
type Config = z.infer<typeof ConfigSchema>;

export function effectiveWriteMode(p: Profile, platform?: Platform): WriteMode {
  if (!p.writes) return 'readonly';
  if (platform && p.writes.platforms?.[platform]) return p.writes.platforms[platform]!;
  return p.writes.mode;
}

export function effectiveMaxUploadBytes(p: Profile): number {
  return p.writes?.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
}

export function stateHome() {
  if (process.env.LMS_HOME) return resolve(process.env.LMS_HOME);
  const base = process.platform === 'win32' ? (process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'))
    : process.platform === 'darwin' ? join(homedir(), 'Library', 'Application Support')
    : (process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'));
  return join(base, 'lms-cli');
}
export async function ensureHome() { await mkdir(stateHome(), { recursive: true, mode: 0o700 }); }
export async function atomicWrite(file: string, content: string | Buffer) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try { await writeFile(tmp, content, { mode: 0o600, flag: 'wx' }); await rename(tmp, file); }
  finally { await rm(tmp, { force: true }); }
}
export async function locked<T>(fn: () => Promise<T>): Promise<T> {
  await ensureHome();
  const release = await lockfile.lock(stateHome(), { retries: { retries: 20, minTimeout: 50, maxTimeout: 200 }, stale: 30_000 });
  try { return await fn(); } finally { await release(); }
}
export async function loadConfig(): Promise<Config> {
  try { return ConfigSchema.parse(JSON.parse(await readFile(join(stateHome(), 'profiles.json'), 'utf8'))); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, profiles: [] };
    throw new LmsError('CONFIG_INVALID', 'Profile configuration is invalid; it has not been overwritten.');
  }
}
export async function addProfile(input: unknown) {
  const parsed = ProfileSchema.safeParse(input);
  if (!parsed.success) throw new LmsError('BAD_INPUT', parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '));
  return locked(async () => {
    const config = await loadConfig();
    if (config.profiles.some(p => p.id === parsed.data.id)) throw new LmsError('PROFILE_EXISTS', 'That profile already exists. Use a new ID for another school/account.');
    config.profiles.push(parsed.data); config.active ??= parsed.data.id;
    await atomicWrite(join(stateHome(), 'profiles.json'), JSON.stringify(config, null, 2));
    return parsed.data;
  });
}
export async function useProfile(id: string) {
  return locked(async () => {
    const c = await loadConfig();
    if (!c.profiles.some(p => p.id === id)) throw new LmsError('PROFILE_NOT_FOUND', 'Unknown profile. Run lms profiles list.');
    c.active = id; await atomicWrite(join(stateHome(), 'profiles.json'), JSON.stringify(c, null, 2)); return { active: id };
  });
}
export async function setProfileWrites(
  id: string | undefined,
  options: { mode?: WriteMode; platform?: Platform; maxUploadBytes?: number },
) {
  if (options.mode !== undefined && !WriteModeSchema.safeParse(options.mode).success) {
    throw new LmsError('BAD_INPUT', 'Write mode must be readonly, draft, or standard.');
  }
  if (options.maxUploadBytes !== undefined && (!Number.isSafeInteger(options.maxUploadBytes) || options.maxUploadBytes < 1 || options.maxUploadBytes > MAX_ALLOWED_UPLOAD_BYTES)) {
    throw new LmsError('BAD_INPUT', `maxUploadBytes must be an integer between 1 and ${MAX_ALLOWED_UPLOAD_BYTES}.`);
  }
  if (options.mode === undefined && options.maxUploadBytes === undefined) {
    throw new LmsError('BAD_INPUT', 'Specify --mode <readonly|draft|standard> and/or --max-upload-bytes <n>.');
  }
  return locked(async () => {
    const c = await loadConfig();
    const index = c.profiles.findIndex(p => p.id === (id ?? c.active));
    if (index < 0) throw new LmsError('PROFILE_NOT_FOUND', 'Unknown profile. Run lms profiles list.');
    const existing = c.profiles[index]!;
    if (options.platform && !existing[options.platform]) {
      throw new LmsError('NOT_CONFIGURED', `${options.platform} is not configured in profile ${existing.id}.`);
    }
    const nextWrites: ProfileWrites = {
      mode: existing.writes?.mode ?? 'readonly',
      ...(existing.writes?.platforms ? { platforms: { ...existing.writes.platforms } } : {}),
      ...(existing.writes?.maxUploadBytes !== undefined ? { maxUploadBytes: existing.writes.maxUploadBytes } : {}),
    };
    if (options.mode !== undefined) {
      if (options.platform) {
        nextWrites.platforms = { ...(nextWrites.platforms ?? {}), [options.platform]: options.mode };
      } else {
        nextWrites.mode = options.mode;
        if (options.mode === 'readonly') delete nextWrites.platforms;
      }
    }
    if (options.maxUploadBytes !== undefined) nextWrites.maxUploadBytes = options.maxUploadBytes;
    const hasPlatformOverrides = Boolean(nextWrites.platforms && Object.keys(nextWrites.platforms).length);
    const isDefaultReadonly = nextWrites.mode === 'readonly' && !hasPlatformOverrides && nextWrites.maxUploadBytes === undefined;
    const updated: Profile = ProfileSchema.parse({
      ...existing,
      writes: isDefaultReadonly ? undefined : nextWrites,
    });
    if (updated.writes === undefined) delete updated.writes;
    c.profiles[index] = updated;
    await atomicWrite(join(stateHome(), 'profiles.json'), JSON.stringify(c, null, 2));
    return {
      ok: true,
      profile: updated.id,
      writes: updated.writes ?? { mode: 'readonly' as const },
      effective: Object.fromEntries(platforms(updated).map(pl => [pl, effectiveWriteMode(updated, pl)])),
      maxUploadBytes: effectiveMaxUploadBytes(updated),
    };
  });
}
export async function getProfile(id?: string): Promise<Profile> {
  const c = await loadConfig(); const p = c.profiles.find(p => p.id === (id ?? c.active));
  if (!p) throw new LmsError('PROFILE_NOT_FOUND', 'School/account profile not found.', 'Run lms setup to search your school or paste any LMS URL, or run lms profiles list.');
  return p;
}
export function planAttachProfilePlatforms(
  existing: Profile,
  additions: Partial<Record<Platform, string>>,
  options: { replace?: boolean } = {},
): Profile {
  const entries = Object.entries(additions).filter(([, value]) => value !== undefined) as Array<[Platform, string]>;
  if (!entries.length) {
    throw new LmsError('BAD_INPUT', `Provide at least one platform URL (${platformIds.map(p => `--${p}`).join(', ')}).`);
  }
  const normalized: Partial<Record<Platform, string>> = {};
  for (const [platform, raw] of entries) {
    const def = platformDefinitions.find(d => d.id === platform);
    if (!def) throw new LmsError('UNSUPPORTED_PLATFORM', `Unknown platform ${platform}.`);
    const parsed = platformUrlSchema(Boolean(def.supportsSubpath)).safeParse(raw.trim());
    if (!parsed.success) {
      throw new LmsError('BAD_INPUT', `${def.label}: ${parsed.error.issues[0]?.message ?? 'Invalid HTTPS URL.'}`);
    }
    if (existing[platform] && existing[platform] !== parsed.data && !options.replace) {
      throw new LmsError('PLATFORM_EXISTS', `Profile ${existing.id} already has ${platform} (${existing[platform]}). Pass --replace to update it.`);
    }
    normalized[platform] = parsed.data;
  }
  return ProfileSchema.parse({ ...existing, ...normalized });
}
export async function attachProfilePlatformsUnlocked(
  id: string | undefined,
  additions: Partial<Record<Platform, string>>,
  options: { replace?: boolean } = {},
) {
  const c = await loadConfig();
  const index = c.profiles.findIndex(p => p.id === (id ?? c.active));
  if (index < 0) throw new LmsError('PROFILE_NOT_FOUND', 'Unknown profile. Run lms profiles list.');
  const existing = c.profiles[index]!;
  const updated = planAttachProfilePlatforms(existing, additions, options);
  c.profiles[index] = updated;
  await atomicWrite(join(stateHome(), 'profiles.json'), JSON.stringify(c, null, 2));
  return {
    ok: true as const,
    profile: updated,
    note: 'Platform URL saved. Run `lms auth login` or `lms setup` to authorize and verify the new platform.',
  };
}
export async function attachProfilePlatforms(
  id: string | undefined,
  additions: Partial<Record<Platform, string>>,
  options: { replace?: boolean } = {},
) {
  return locked(() => attachProfilePlatformsUnlocked(id, additions, options));
}
export async function removeProfile(id: string) {
  return locked(async () => {
    const c = await loadConfig();
    const index = c.profiles.findIndex(p => p.id === id);
    if (index < 0) throw new LmsError('PROFILE_NOT_FOUND', 'Unknown profile. Run lms profiles list.');
    const [removed] = c.profiles.splice(index, 1);
    if (c.active === id) c.active = c.profiles[0]?.id;
    await atomicWrite(join(stateHome(), 'profiles.json'), JSON.stringify(c, null, 2));
    return { removed: removed!, active: c.active ?? null };
  });
}
export function exportSchoolPreset(
  p: Profile,
  options: { aliases?: string[]; region?: string; authHint?: string; reference?: string } = {},
) {
  const platformUrls = Object.fromEntries(
    platforms(p).map(k => [k, p[k]!]),
  ) as Partial<Record<Platform, string>>;
  return {
    id: p.id,
    label: p.label,
    aliases: options.aliases?.length ? options.aliases : [p.id, p.label],
    ...(options.region ? { region: options.region.toUpperCase() } : {}),
    timezone: p.timezone,
    platforms: platformUrls,
    ...(options.authHint ? { authHint: options.authHint } : {}),
    compatibility: 'Community-contributed preset URLs; school SSO and individual features require live verification.',
    ...(options.reference ? { reference: options.reference } : {}),
  };
}
export function platforms(p: Profile): Platform[] { return platformIds.filter(k => p[k]); }

export interface SchoolPreset {
  name: string;
  profile: Profile;
  aliases: readonly string[];
  region?: string;
  authHint?: string;
  compatibility: string;
  reference?: string;
}

export const presets: ReadonlyArray<SchoolPreset> = bundledSchoolCatalog.map(entry => ({
  name: entry.id,
  profile: ProfileSchema.parse({ id: entry.id, label: entry.label, timezone: entry.timezone, ...entry.platforms }),
  aliases: entry.aliases,
  ...(entry.region ? { region: entry.region } : {}),
  ...(entry.authHint ? { authHint: entry.authHint } : {}),
  compatibility: entry.compatibility,
  ...(entry.reference ? { reference: entry.reference } : {}),
}));

export function bundledPresetProfile(name: string): Profile {
  const found = presets.find(p => p.name === name);
  if (!found) throw new LmsError('BAD_INPUT', `Unknown bundled preset: ${name}.`);
  return found.profile;
}

export async function listPresets(): Promise<Array<SchoolPreset & { source: 'bundled' | 'custom-catalog' }>> {
  const custom = await loadCustomSchoolCatalog(stateHome());
  return [
    ...presets.map(p => ({ ...p, source: 'bundled' as const })),
    ...custom.entries.map(entry => ({
      name: entry.id,
      profile: ProfileSchema.parse({ id: entry.id, label: entry.label, timezone: entry.timezone, ...entry.platforms }),
      aliases: entry.aliases,
      ...(entry.region ? { region: entry.region } : {}),
      ...(entry.authHint ? { authHint: entry.authHint } : {}),
      compatibility: entry.compatibility,
      ...(entry.reference ? { reference: entry.reference } : {}),
      source: 'custom-catalog' as const,
    })),
  ];
}

export async function initProfile(options: Partial<Profile> & { preset?: string }) {
  if (!options.preset) { const { preset: _preset, ...fields } = options; return addProfile(fields); }
  if (Object.entries(options).some(([key, value]) => key !== 'preset' && value !== undefined)) {
    throw new LmsError('BAD_INPUT', 'Choose either a preset or custom profile fields, not both.');
  }
  const all = await listPresets();
  const preset = all.find(p => p.name === options.preset);
  if (!preset) throw new LmsError('BAD_INPUT', 'Unknown preset. Run lms presets, or configure a custom school with lms init --help.');
  const existing = (await loadConfig()).profiles.find(p => p.id === preset.profile.id);
  if (existing && Object.entries(preset.profile).every(([key, value]) => existing[key as keyof Profile] === value)) return existing;
  return addProfile(preset.profile);
}
