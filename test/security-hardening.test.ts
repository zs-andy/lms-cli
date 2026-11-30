import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { htmlToText as bbHtmlToText } from '../vendor/blackboard/src/lib/extract.js';
import { table } from '../vendor/blackboard/src/tools/helpers.js';
import { loadConfigOrNull, saveConfig } from '../vendor/blackboard/src/config.js';
import { importHar } from '../vendor/blackboard/src/auth/har.js';
import { htmlToText as canvasHtmlToText, stripMarkupTags } from '../vendor/canvas/src/html.js';

test('Blackboard and Canvas HTML strippers eliminate nested scripts, comments, and tags cleanly', () => {
  const nasty = '<p>Before</p><scr<script>ipt>alert(1)</script><STYLE>body{}</STYLE><!-- <!-- nested --> --><b>After</b>';
  const bb = bbHtmlToText(nasty);
  assert.match(bb, /Before/);
  assert.match(bb, /After/);
  assert.doesNotMatch(bb, /<script|alert\(1\)|body\{\}|<!--/i);

  const cv = canvasHtmlToText('<p>Intro</p><SCRIPT type="text/javascript">evil()</SCRIPT><a href="https://example.edu"><span>Link</span></a>');
  assert.match(cv, /Intro/);
  assert.match(cv, /Link \(https:\/\/example\.edu\)/);
  assert.doesNotMatch(cv, /evil\(\)|<script/i);
  assert.equal(stripMarkupTags('<w:t>Hello</w:t>'), 'Hello');
  assert.equal(stripMarkupTags('a < b'), 'a < b');
});

test('Blackboard markdown table escapes pipes safely without mangling Windows backslashes', () => {
  const rendered = table([
    { field: 'saved to', value: 'C:\\Users\\student\\notes.pdf' },
    { field: 'title', value: 'Week 1 \\| Lab | Notes' },
  ]);
  assert.match(rendered, /C:\\Users\\student\\notes\.pdf/);
  assert.match(rendered, /Week 1 \\&#124; Lab &#124; Notes/);
  for (const line of rendered.split('\n')) {
    assert.equal(line.split('|').length, 4, `unexpected unescaped pipe in row: ${line}`);
  }
});

test('Blackboard config saves atomically and HAR import reads via a single file descriptor', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bb-sec-hardening-'));
  const prevState = process.env.BLACKBOARD_MCP_STATE_DIR;
  const prevUrl = process.env.BLACKBOARD_URL;
  process.env.BLACKBOARD_MCP_STATE_DIR = dir;
  delete process.env.BLACKBOARD_URL;
  t.after(async () => {
    if (prevState === undefined) delete process.env.BLACKBOARD_MCP_STATE_DIR;
    else process.env.BLACKBOARD_MCP_STATE_DIR = prevState;
    if (prevUrl === undefined) delete process.env.BLACKBOARD_URL;
    else process.env.BLACKBOARD_URL = prevUrl;
    await rm(dir, { recursive: true, force: true });
  });

  assert.equal(loadConfigOrNull(), null);
  const saved = saveConfig({ baseUrl: 'https://learn.example.edu' });
  assert.equal(saved.baseUrl, 'https://learn.example.edu');
  assert.equal(loadConfigOrNull()?.baseUrl, 'https://learn.example.edu');
  assert.deepEqual((await readdir(dir)).filter(f => f.endsWith('.tmp')), []);

  const badHar = join(dir, 'bad.har');
  await writeFile(badHar, '{not-json');
  await assert.rejects(importHar(badHar), /Could not parse/);
});
