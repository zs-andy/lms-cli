import { searchSchools, type SchoolMatch, type SchoolSearchOptions } from './schools.js';
import { getPlatform, platformDefinitions } from './platforms/registry.js';
import { question } from './terminal.js';
import { LmsError } from './errors.js';

function onlineDirectoryLabels(platform?: string): string {
  const defs = platform ? [getPlatform(platform)] : platformDefinitions;
  return defs
    .filter(def => def.discovery?.mode === 'online-directory')
    .map(def => `${def.label} official directory`)
    .join(', ');
}

function sourceDisplayLabel(source: string): string {
  if (source === 'preset') return 'Local preset';
  if (source === 'custom-catalog') return 'Local custom catalog';
  const matched = platformDefinitions.find(def => def.discovery?.sourceId === source);
  return matched ? `${matched.label} official directory` : source;
}

export async function selectSchool(
  initialQuery: string | undefined,
  options: SchoolSearchOptions = {},
  ask = question,
  search = searchSchools,
  print = (message: string) => { process.stderr.write(`${message}\n`); },
): Promise<SchoolMatch | undefined> {
  const directories = onlineDirectoryLabels(options.platform);
  const localOnly = options.offline || !directories;
  print(localOnly ? 'Searching local school presets only.' : `Online search sends only the school name or domain to ${directories} (no account or credentials).`);
  let query = initialQuery;
  for (;;) {
    query ??= await ask('School name or domain (leave blank for manual URL entry, q to cancel)');
    if (!query || query.toLowerCase() === 'custom') return;
    if (query.toLowerCase() === 'q') throw new LmsError('CANCELLED', 'Cancelled; no school configuration was saved.');
    let result;
    try { result = await search(query, options); }
    catch (error) {
      if (!(error instanceof LmsError) || error.code !== 'BAD_INPUT') throw error;
      print(error.message); query = undefined; continue;
    }
    for (const source of result.sources) if (source.status !== 'ok') print(source.message);
    if (!result.matches.length) print('No matches found from current sources. Try another keyword or enter the school URL manually.');
    else {
      result.matches.forEach((match, index) => {
        const sourceLabel = sourceDisplayLabel(match.source);
        print(`${index + 1}. ${match.name} [${sourceLabel}]\n   ${Object.entries(match.platforms).map(([platform, origin]) => `${platform}: ${origin}`).join(' · ')}`);
      });
      print(result.note);
    }
    for (;;) {
      const selected = await ask('Enter a number to select, r to search again, m for manual entry, q to cancel');
      if (selected.toLowerCase() === 'q') throw new LmsError('CANCELLED', 'Cancelled; no school configuration was saved.');
      if (selected.toLowerCase() === 'm') return;
      if (selected.toLowerCase() === 'r') { query = undefined; break; }
      if (/^[1-9]\d*$/.test(selected)) {
        const match = result.matches[Number(selected) - 1];
        if (match) return match;
      }
      print('Enter a listed number, or r / m / q.');
    }
  }
}
