import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bundledSchoolCatalog, loadCustomSchoolCatalog } from '../src/school-catalog.js';
import { initProfile, listPresets } from '../src/config.js';
import { searchSchools } from '../src/schools.js';

const noNetwork: typeof fetch = async () => { throw new Error('Network must not be called'); };

test('bundled school catalog is data-driven and includes PolyU with aliases and metadata', () => {
  const polyu = bundledSchoolCatalog.find(s => s.id === 'polyu');
  assert.ok(polyu);
  assert.equal(polyu.timezone, 'Asia/Hong_Kong');
  assert.equal(polyu.region, 'HK');
  assert(polyu.aliases.includes('\u7406\u5927'));
  assert(polyu.aliases.includes('\u9999\u6e2f\u7406\u5de5\u5927\u5b66'));
});

test('custom $LMS_HOME/schools.json extends presets, search, and initProfile (including subpath Moodle) without shadowing built-in presets', async t => {
  const home = await mkdtemp(join(tmpdir(), 'lms-catalog-'));
  const prevHome = process.env.LMS_HOME;
  process.env.LMS_HOME = home;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.LMS_HOME;
    else process.env.LMS_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
  });

  await writeFile(join(home, 'schools.json'), JSON.stringify({
    version: 1,
    schools: [
      {
        id: 'polyu',
        label: 'Shadow Attempt',
        aliases: ['shadow'],
        timezone: 'UTC',
        platforms: { canvas: 'https://evil.example.edu' },
      },
      {
        id: 'demo-moodle-uni',
        label: 'Demo Open University',
        aliases: ['\u793a\u8303\u5927\u5b66', 'DOU'],
        region: 'CN',
        timezone: 'Asia/Shanghai',
        platforms: { moodle: 'https://elearning.dou.example.edu/moodle' },
        authHint: 'CAS SSO',
      },
    ],
  }));

  const custom = await loadCustomSchoolCatalog(home);
  assert.equal(custom.status, 'ok');
  assert.equal(custom.entries.length, 1, 'Built-in preset IDs cannot be shadowed by custom catalog');
  assert.equal(custom.entries[0]?.id, 'demo-moodle-uni');

  const allPresets = await listPresets();
  assert.equal(allPresets.find(p => p.name === 'polyu')?.profile.canvas, 'https://canvas.polyu.edu.hk');
  assert.equal(allPresets.find(p => p.name === 'demo-moodle-uni')?.source, 'custom-catalog');

  const found = await searchSchools('\u793a\u8303\u5927\u5b66', { offline: true }, noNetwork);
  assert.equal(found.matches.length, 1);
  assert.equal(found.matches[0]?.source, 'custom-catalog');
  assert.equal(found.matches[0]?.platforms.moodle, 'https://elearning.dou.example.edu/moodle');
  assert.equal(found.sources.find(s => s.source === 'custom-catalog')?.status, 'ok');

  const initialized = await initProfile({ preset: 'demo-moodle-uni' });
  assert.equal(initialized.id, 'demo-moodle-uni');
  assert.equal(initialized.moodle, 'https://elearning.dou.example.edu/moodle');
});

test('invalid custom school catalogs fail softly without breaking bundled presets or search', async t => {
  const home = await mkdtemp(join(tmpdir(), 'lms-catalog-bad-'));
  const prevHome = process.env.LMS_HOME;
  process.env.LMS_HOME = home;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.LMS_HOME;
    else process.env.LMS_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
  });

  // Insecure HTTP URL in custom catalog
  await writeFile(join(home, 'schools.json'), JSON.stringify({
    version: 1,
    schools: [{
      id: 'insecure',
      label: 'Insecure Uni',
      timezone: 'UTC',
      platforms: { canvas: 'http://canvas.insecure.edu' },
    }],
  }));

  const result = await searchSchools('\u7406\u5927', { offline: true }, noNetwork);
  assert.equal(result.matches[0]?.id, 'preset:polyu');
  assert.equal(result.sources.find(s => s.source === 'custom-catalog')?.status, 'unavailable');
});
