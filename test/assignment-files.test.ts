import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { embeddedContentFiles } from '../vendor/blackboard/src/lib/brief.js';
import { downloadToDisk } from '../vendor/blackboard/src/lib/files.js';
import type { HttpClient } from '../vendor/blackboard/src/client/http.js';

const origin = 'https://learn.example.edu';
const handler = 'resource/x-bb-asmt-test-link';

test('files in assignment instructions retain their names and order alongside body files', () => {
  const body = '<a href="/bbcswebdav/course/start%20here.txt">Download</a>';
  const instructions = body +
    '<a href="https://learn.example.edu/bbcswebdav/xid-1?x=1&amp;y=2"><span>\u4f5c\u4e1a 5.pdf</span></a>' +
    '<a href="/bbcswebdav/xid-2">starter.zip</a>';
  const item = { id: '1', body: { rawText: body }, contentHandler: handler,
    contentDetail: { [handler]: { test: { assessment: { instructions: { displayText: instructions } } } } } };
  assert.deepEqual(embeddedContentFiles(item, origin), [
    { url: '/bbcswebdav/course/start%20here.txt', fileName: 'start here.txt' },
    { url: '/bbcswebdav/xid-1?x=1&y=2', fileName: '\u4f5c\u4e1a 5.pdf' },
    { url: '/bbcswebdav/xid-2', fileName: 'starter.zip' },
  ]);
});

test('only file links on the configured school origin are passed to the reader', () => {
  const urls = [
    'https://foreign.example/bbcswebdav/key',
    '//foreign.example/bbcswebdav/key',
    'http://learn.example.edu/bbcswebdav/key',
    'https://user@learn.example.edu/bbcswebdav/key',
    '/bbcswebdav/../other',
    '/bbcswebdav/%2e%2e/other',
    '/not-a-file',
  ];
  const body = urls.map(url => `<a href="${url}">file</a>`).join('') +
    '<embed src="/bbcswebdav/100%.txt">';
  assert.deepEqual(embeddedContentFiles({ id: '1', body: { rawText: body } }, origin),
    [{ url: '/bbcswebdav/100%.txt', fileName: '100%.txt' }]);
  assert.deepEqual(embeddedContentFiles({ id: '1' }, origin), []);
});

test('prose anchor text with periods does not strip URL extensions; uppercase tags and late labels are preserved', () => {
  const body = [
    '<a href="/bbcswebdav/course/rubric.pdf">Click here for rubric.</a>',
    '<a href="/bbcswebdav/course/lecture.pdf">Dr. Wang lecture</a>',
    '<a href="/bbcswebdav/course/lab.zip">Version 2.0</a>',
    '<embed src="/bbcswebdav/xid-3">',
    '<A HREF="https://learn.example.edu/bbcswebdav/xid-3">handout.pdf</A>',
  ].join('');
  assert.deepEqual(embeddedContentFiles({ id: '1', body: { rawText: body } }, origin), [
    { url: '/bbcswebdav/course/rubric.pdf', fileName: 'rubric.pdf' },
    { url: '/bbcswebdav/course/lecture.pdf', fileName: 'lecture.pdf' },
    { url: '/bbcswebdav/course/lab.zip', fileName: 'lab.zip' },
    { url: '/bbcswebdav/xid-3', fileName: 'handout.pdf' },
  ]);
});

test('downloadToDisk verifies SHA-256 before reusing same-name files and skips directories', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'bb-cache-check-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const payloads = [Buffer.from('AAAA'), Buffer.from('AAAA'), Buffer.from('BBBB'), Buffer.from('CCCC')];
  let idx = 0;
  const http = {
    request: async ({ path }: { path: string }) => {
      const body = payloads[idx++]!;
      const res = new Response(body, { headers: { 'content-type': 'text/plain' } });
      return { url: `${origin}${path}`, headers: res.headers, body: res };
    },
  } as unknown as HttpClient;

  const first = await downloadToDisk(http, '/bbcswebdav/xid-1', { dir, fileName: 'notes.txt', maxBytes: 1024 });
  assert.equal(first.cached, false);
  const second = await downloadToDisk(http, '/bbcswebdav/xid-1', { dir, fileName: 'notes.txt', maxBytes: 1024 });
  assert.equal(second.cached, true);
  assert.equal(second.path, first.path);

  const third = await downloadToDisk(http, '/bbcswebdav/xid-2', { dir, fileName: 'notes.txt', maxBytes: 1024 });
  assert.equal(third.cached, false);
  assert.notEqual(third.path, first.path);
  assert.equal(await readFile(first.path, 'utf8'), 'AAAA');
  assert.equal(await readFile(third.path, 'utf8'), 'BBBB');

  await mkdir(join(dir, 'folder.txt'));
  const fourth = await downloadToDisk(http, '/bbcswebdav/xid-3', { dir, fileName: 'folder.txt', maxBytes: 1024 });
  assert.equal(fourth.cached, false);
  assert.equal(await readFile(fourth.path, 'utf8'), 'CCCC');
});
