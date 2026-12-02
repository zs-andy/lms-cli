import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { getProfile } from '../config.js';
import { LmsError } from '../errors.js';
import { exportCalendar, listItems, removeItem, setItemStatus, upsertItems } from '../items.js';
import { readStdinBounded, type CliContext } from './shared.js';

export function registerItemCommands(ctx: CliContext) {
  const { program, profileId, out } = ctx;

  const items = program.command('items').description('Local source-backed tasks; never writes to the LMS');
  items.command('list').action(async () => out(await listItems(await getProfile(profileId()))));
  items.command('upsert')
    .description('Upsert source-backed local items from --file, --json, or --stdin')
    .option('--file <path>', 'JSON file containing an array of source-backed items')
    .option('--json <array>', 'Inline JSON array of source-backed items')
    .option('--stdin', 'Read JSON array of source-backed items from stdin')
    .action(async o => {
      const sources = [Boolean(o.file), Boolean(o.json), Boolean(o.stdin)].filter(Boolean).length;
      if (sources !== 1) throw new LmsError('BAD_INPUT', 'Provide exactly one of --file <path>, --json <array>, or --stdin.');
      const raw = o.file ? await readFile(resolve(o.file), 'utf8') : o.json ? String(o.json) : await readStdinBounded(512 * 1024, 'items JSON');
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { throw new LmsError('BAD_INPUT', 'Expected valid JSON for items.'); }
      out(await upsertItems(await getProfile(profileId()), parsed));
    });
  items.command('status <id> <status>')
    .description('Update a local item status (open | done | cancelled)')
    .action(async (id, status) => out(await setItemStatus(await getProfile(profileId()), id, status)));
  items.command('remove <id>')
    .description('Remove a local item by ID')
    .action(async id => out({ ok: true, ...(await removeItem(await getProfile(profileId()), id)) }));
  items.command('export')
    .requiredOption('--out <ics>', 'New output filename (existing files are not overwritten)')
    .action(async o => {
      const p = await getProfile(profileId());
      const result = exportCalendar(p, await listItems(p));
      try {
        await writeFile(o.out, result.ics, { flag: 'wx', mode: 0o600 });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
          throw new LmsError('FILE_EXISTS', `Destination file already exists: ${o.out}.`, 'Choose a new filename; existing files are never overwritten.');
        }
        throw err;
      }
      out({ ok: true, out: o.out, excluded: result.excluded, note: result.note });
    });
}
