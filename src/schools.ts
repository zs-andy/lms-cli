import { listPresets, stateHome, type Platform } from './config.js';
import { LmsError } from './errors.js';
import { platformDefinitions, platformIds } from './platforms/registry.js';
import { loadCustomSchoolCatalog } from './school-catalog.js';
import { CANVAS_DIRECTORY, directoryOrigin } from './platforms/canvas/discovery.js';

export { CANVAS_DIRECTORY, directoryOrigin };

const unsafeText = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
export type SchoolMatch = {
  id: string; name: string; source: string;
  platforms: Partial<Record<Platform, string>>; timezone?: string; region?: string; authHint?: string;
};
export type SchoolSearchOptions = { platform?: Platform; offline?: boolean };
export type SchoolSearchResult = {
  ok: true; query: string; matches: SchoolMatch[]; partial: boolean;
  sources: Array<{ source: string; status: 'ok' | 'offline' | 'unavailable' | 'unsupported'; message: string }>;
  note: string;
};

function queryText(input: string): string {
  if (typeof input !== 'string' || unsafeText.test(input)) throw new LmsError('BAD_INPUT', 'Enter a school name or domain without control characters.');
  const query = input.normalize('NFKC').trim();
  if (query.length < 2 || query.length > 120 || /[\/@?#:]/.test(query)) throw new LmsError('BAD_INPUT', 'Search query must be a 2-120 character school name or domain; pass full LMS URLs to `lms detect` or `lms setup --url`.');
  return query;
}

export async function searchSchools(input: string, options: SchoolSearchOptions = {}, fetcher: typeof fetch = fetch): Promise<SchoolSearchResult> {
  const query = queryText(input);
  if (options.platform && !platformIds.includes(options.platform)) throw new LmsError('BAD_INPUT', `School search supports: ${platformIds.join(', ')}.`);
  const needle = query.toLocaleLowerCase();
  const matches: SchoolMatch[] = [];
  const allPresets = await listPresets();
  for (const preset of allPresets) {
    const { label, timezone } = preset.profile;
    const origins = Object.fromEntries(
      Object.entries(preset.profile).filter(([key, value]) => typeof value === 'string' && (platformIds as readonly string[]).includes(key) && (!options.platform || key === options.platform)),
    ) as SchoolMatch['platforms'];
    const haystack = [preset.name, label, ...preset.aliases, ...(preset.region ? [preset.region] : []), ...Object.values(origins)];
    if (Object.keys(origins).length && haystack.some(value => value.toLocaleLowerCase().includes(needle))) {
      matches.push({
        id: `${preset.source === 'custom-catalog' ? 'custom' : 'preset'}:${preset.name}`,
        name: label,
        source: preset.source === 'custom-catalog' ? 'custom-catalog' : 'preset',
        platforms: origins,
        timezone,
        ...(preset.region ? { region: preset.region } : {}),
        ...(preset.authHint ? { authHint: preset.authHint } : {}),
      });
    }
  }

  const sources: SchoolSearchResult['sources'] = [{ source: 'preset', status: 'ok', message: 'Bundled school presets distributed with lms-cli (src/data/schools.json).' }];
  const customStatus = await loadCustomSchoolCatalog(stateHome());
  if (customStatus.status === 'ok') {
    sources.push({ source: 'custom-catalog', status: 'ok', message: customStatus.message });
  } else if (customStatus.status === 'invalid') {
    sources.push({ source: 'custom-catalog', status: 'unavailable', message: customStatus.message });
  }

  const targetPlatforms = options.platform
    ? platformDefinitions.filter(p => p.id === options.platform)
    : platformDefinitions;

  for (const def of targetPlatforms) {
    if (def.discovery?.mode === 'online-directory' && def.discovery.searchOnline) {
      if (options.offline) {
        sources.push({ source: def.discovery.sourceId, status: 'offline', message: 'Offline mode enabled; showing local presets only.' });
      } else {
        try {
          const rows = await def.discovery.searchOnline(query, fetcher);
          for (const row of rows.slice(0, 20)) {
            if (!row || !row.name || !row.url || unsafeText.test(row.name)) continue;
            matches.push({
              id: row.id,
              name: row.name,
              source: def.discovery.sourceId,
              platforms: { [def.id]: row.url } as SchoolMatch['platforms'],
              ...(row.timezone ? { timezone: row.timezone } : {}),
              ...(row.region ? { region: row.region } : {}),
              ...(row.authHint ? { authHint: row.authHint } : {}),
            });
          }
          sources.push({ source: def.discovery.sourceId, status: 'ok', message: def.discovery.note });
        } catch {
          sources.push({
            source: def.discovery.sourceId,
            status: 'unavailable',
            message: def.discovery.unavailableMessage ?? `${def.label} online directory is temporarily unavailable; retry, choose a local preset, or enter the school URL manually.`,
          });
        }
      }
    } else {
      const sourceId = def.discovery?.sourceId ?? `${def.id}-directory`;
      const note = def.discovery?.note ?? `${def.label} currently supports local preset search and manual URL setup; no public online directory is connected.`;
      sources.push({ source: sourceId, status: 'unsupported', message: note });
    }
  }

  return { ok: true, query, matches, sources, partial: sources.some(s => s.status !== 'ok'), note: 'Search results help discover school URLs and are not compatibility certifications. Verify the school and domain before saving, then run `lms check` after sign-in. SSO login options are chosen on your school page.' };
}
