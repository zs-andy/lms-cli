import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { platformDefinitions, platformIds, type PlatformId } from './platforms/registry.js';
import { platformUrlSchema } from './url.js';
import bundledSchools from './data/schools.json' with { type: 'json' };

const unsafeText = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
const SafeLabel = z.string().trim().min(1).max(120).refine(s => !unsafeText.test(s), 'Must not contain control characters');
const IanaTimezone = z.string().refine(s => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: s });
    return true;
  } catch {
    return false;
  }
}, 'Use an IANA timezone');

const catalogPlatformFields = Object.fromEntries(
  platformDefinitions.map(def => [def.id, platformUrlSchema(Boolean(def.supportsSubpath)).optional()]),
) as Record<PlatformId, ReturnType<typeof platformUrlSchema> extends infer S ? z.ZodOptional<any> : never>;

export const SchoolCatalogEntrySchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/),
  label: SafeLabel,
  aliases: z.array(SafeLabel).max(20).default([]),
  region: z.string().regex(/^[A-Z]{2,3}$/).optional(),
  timezone: IanaTimezone,
  platforms: z.object(catalogPlatformFields).strict().refine(
    p => platformIds.some(id => Boolean((p as Record<string, string | undefined>)[id])),
    'Configure at least one supported platform URL',
  ),
  authHint: SafeLabel.optional(),
  compatibility: SafeLabel.default('Preset URLs only; school SSO and individual features still require live verification.'),
  reference: z.string().url().refine(u => u.startsWith('https://'), 'Reference must be HTTPS').optional(),
}).strict();

export const SchoolCatalogSchema = z.object({
  version: z.literal(1),
  schools: z.array(SchoolCatalogEntrySchema).max(500),
}).strict().refine(
  c => new Set(c.schools.map(s => s.id)).size === c.schools.length,
  'School catalog entries must have unique IDs',
);

export type SchoolCatalogEntry = z.infer<typeof SchoolCatalogEntrySchema>;

/** Validated built-in community school catalog bundled with lms-cli. */
export const bundledSchoolCatalog: readonly SchoolCatalogEntry[] = SchoolCatalogSchema.parse(bundledSchools).schools;

/**
 * Load optional user/community-supplied school catalog from `$LMS_HOME/schools.json`
 * (or `LMS_SCHOOLS_FILE`). Missing files return an empty list; invalid files return
 * a diagnostic error without overriding built-in presets or crashing discovery.
 */
export async function loadCustomSchoolCatalog(
  homeDir: string,
  overridePath = process.env.LMS_SCHOOLS_FILE,
): Promise<{ entries: SchoolCatalogEntry[]; status: 'none' | 'ok' | 'invalid'; message: string }> {
  const filePath = overridePath?.trim() || join(homeDir, 'schools.json');
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { entries: [], status: 'none', message: 'No local custom school catalog configured.' };
    }
    return { entries: [], status: 'invalid', message: 'Local custom school catalog could not be read and was skipped.' };
  }
  if (Buffer.byteLength(raw, 'utf8') > 512 * 1024) {
    return { entries: [], status: 'invalid', message: 'Local custom school catalog exceeds the 512 KiB limit and was skipped.' };
  }
  try {
    const parsed = SchoolCatalogSchema.parse(JSON.parse(raw));
    const builtInIds = new Set(bundledSchoolCatalog.map(s => s.id));
    const entries = parsed.schools.filter(s => !builtInIds.has(s.id));
    return { entries, status: 'ok', message: `Loaded ${entries.length} local custom school preset(s).` };
  } catch {
    return { entries: [], status: 'invalid', message: 'Local custom school catalog format is invalid and was skipped; check the schema.' };
  }
}
