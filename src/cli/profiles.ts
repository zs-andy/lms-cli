import {
  addProfile,
  effectiveMaxUploadBytes,
  effectiveWriteMode,
  exportSchoolPreset,
  getProfile,
  initProfile,
  listPresets,
  loadConfig,
  Platform,
  platforms,
  removeProfile,
  setProfileWrites,
  useProfile,
  WriteModeSchema,
} from '../config.js';
import { LmsError } from '../errors.js';
import { attachProfileWithVault, vault } from '../vault.js';
import { platformDefinitions, platformIds } from '../platforms/registry.js';
import { confirm, interactive } from '../terminal.js';
import { searchSchools } from '../schools.js';
import { detectSchoolUrl } from '../detect.js';
import { collect, schoolOptions, type CliContext } from './shared.js';

export function registerProfileCommands(ctx: CliContext) {
  const { program, profileId, out } = ctx;

  schoolOptions(
    program.command('init')
      .description('Create a custom school/account profile or use a preset')
      .option('--preset <name>', 'Optional preset; see `lms presets`')
      .option('--id <id>', 'Custom profile ID (lowercase letters, digits and hyphens)'),
  ).action(async o => out(await initProfile(o)));

  program.command('presets')
    .description('List bundled and custom school URL presets; a preset is not a compatibility certification')
    .action(async () => out(await listPresets()));

  program.command('schools')
    .description('Discover school LMS URLs without reading accounts, signing in, or changing config')
    .command('search <query>')
    .description('Search public platform directories and data-driven school presets by name, alias, or domain')
    .option('--platform <name>', `${platformIds.join(' / ')}`)
    .option('--offline', 'Search local presets only')
    .action(async (query, o) => out(await searchSchools(query, { ...o, platform: o.platform ? Platform.parse(o.platform) : undefined })));

  const profilesCommand = program.command('profiles')
    .description('Manage school/account configurations; credentials stay isolated');
  schoolOptions(
    profilesCommand.command('add <id>')
      .description('Add a school/account; does not replace an existing profile or change the active profile'),
  ).action(async (id, o) => out(await addProfile({ id, ...o })));
  profilesCommand.command('list').action(async () => out(await loadConfig()));
  profilesCommand.command('use <id>').action(async id => out(await useProfile(id)));

  const attachCmd = profilesCommand.command('attach [id]')
    .description('Attach an additional LMS platform URL to an existing school profile')
    .option('--url <anyUrl>', 'Auto-detect platform and clean base URL from any pasted school/course link')
    .option('--offline', 'Use offline rules only when resolving --url')
    .option('--replace', 'Allow updating an already-configured platform URL');
  for (const { id, label, supportsSubpath } of platformDefinitions) {
    attachCmd.option(`--${id} <url>`, supportsSubpath ? `${label} HTTPS root or subpath URL` : `${label} HTTPS origin`);
  }
  attachCmd.action(async (id, o) => {
    const additions: Partial<Record<Platform, string>> = Object.fromEntries(
      platformIds.filter(pid => o[pid] !== undefined).map(pid => [pid, o[pid]]),
    );
    if (o.url) {
      if (Object.keys(additions).length) {
        throw new LmsError('BAD_INPUT', 'Do not mix --url with explicit platform URL flags.');
      }
      const detected = await detectSchoolUrl(o.url, { offline: Boolean(o.offline) });
      if (!detected.platform) {
        throw new LmsError(
          'INPUT_REQUIRED',
          `Could not automatically identify the LMS platform for ${detected.origin}.`,
          `Pass an explicit flag (${platformIds.map(pid => `--${pid}`).join(' / ')}) instead.`,
        );
      }
      additions[detected.platform] = detected.baseUrl;
    }
    out(await attachProfileWithVault(id ?? profileId(), additions, { replace: Boolean(o.replace) }));
  });

  profilesCommand.command('remove <id>')
    .description('Remove a saved school profile and delete its local encrypted credentials and items')
    .option('-y, --yes', 'Confirm deleting the profile and its local credentials')
    .action(async (id, o) => {
      if (!o.yes && (!interactive() || !await confirm(`Delete profile ${id} and remove its local encrypted credentials and items?`))) {
        throw new LmsError('CONFIRMATION_REQUIRED', 'Pass --yes to remove a profile and its local credentials.');
      }
      const { removed, active } = await removeProfile(id);
      await vault.removeProfile(removed).catch(() => {});
      out({ ok: true, removed: removed.id, active, localCredentialsRemoved: true });
    });

  profilesCommand.command('export-preset [id]')
    .description('Export a sanitized school preset JSON (zero credentials) to share with classmates or submit a PR to src/data/schools.json')
    .option('--alias <name>', 'Add searchable alias (repeatable, e.g. short name or localized name)', collect, [])
    .option('--region <code2>', '2-letter country/region code, e.g. HK, US, GB, CN')
    .option('--auth-hint <text>', 'Optional SSO/MFA note, e.g. Microsoft Entra ID SSO')
    .option('--reference <url>', 'Optional official school public HTTPS URL')
    .action(async (id, o) => {
      const p = await getProfile(id ?? profileId());
      out({
        ok: true,
        preset: exportSchoolPreset(p, {
          aliases: (o.alias as string[]).length ? (o.alias as string[]) : undefined,
          region: o.region,
          authHint: o.authHint,
          reference: o.reference,
        }),
        note: 'Contains zero passwords, cookies, tokens, or personal data. Place in $LMS_HOME/schools.json for local use or open a PR against src/data/schools.json.',
      });
    });

  profilesCommand.command('writes [id]')
    .description('Inspect or configure per-profile remote write permissions (readonly | draft | standard)')
    .option('--mode <mode>', 'Write mode: readonly (default), draft (file staging & drafts), or standard (draft + submit + reply)')
    .option('--platform <name>', `Optional platform-specific override (${platformIds.join(' / ')})`)
    .option('--max-upload-bytes <n>', 'Optional upload size cap in bytes (default 104857600, max 536870912)')
    .option('-y, --yes', 'Confirm changing local write policy')
    .action(async (id, o) => {
      const targetId = id ?? profileId();
      if (o.mode === undefined && o.maxUploadBytes === undefined) {
        const p = await getProfile(targetId);
        return out({
          ok: true,
          profile: p.id,
          writes: p.writes ?? { mode: 'readonly' },
          effective: Object.fromEntries(platforms(p).map(pl => [pl, effectiveWriteMode(p, pl)])),
          maxUploadBytes: effectiveMaxUploadBytes(p),
        });
      }
      const mode = o.mode !== undefined ? WriteModeSchema.parse(o.mode) : undefined;
      const platform = o.platform ? Platform.parse(o.platform) : undefined;
      const maxUploadBytes = o.maxUploadBytes !== undefined ? Number(o.maxUploadBytes) : undefined;
      const targetProfile = await getProfile(targetId);
      if (!o.yes) {
        const prompt = `Set write mode for ${targetProfile.id}${platform ? ` (${platform})` : ''} to ${mode ?? effectiveWriteMode(targetProfile, platform)}? Quizzes/exams and raw HTTP remain disabled`;
        if (!interactive() || !await confirm(prompt)) {
          throw new LmsError('CONFIRMATION_REQUIRED', 'Pass --yes to change a profile\'s remote write policy.');
        }
      }
      out(await setProfileWrites(targetProfile.id, { mode, platform, maxUploadBytes }));
    });
}
