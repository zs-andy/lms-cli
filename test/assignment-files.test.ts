import assert from 'node:assert/strict';
import { test } from 'node:test';
import { embeddedContentFiles } from '../vendor/blackboard/src/lib/brief.js';

const origin = 'https://learn.example.edu';
const handler = 'resource/x-bb-asmt-test-link';

test('files in assignment instructions retain their names and order alongside body files', () => {
  const body = '<a href="/bbcswebdav/course/start%20here.txt">Download</a>';
  const instructions = body +
    '<a href="https://learn.example.edu/bbcswebdav/xid-1?x=1&amp;y=2"><span>作业 5.pdf</span></a>' +
    '<a href="/bbcswebdav/xid-2">starter.zip</a>';
  const item = { id: '1', body: { rawText: body }, contentHandler: handler,
    contentDetail: { [handler]: { test: { assessment: { instructions: { displayText: instructions } } } } } };
  assert.deepEqual(embeddedContentFiles(item, origin), [
    { url: '/bbcswebdav/course/start%20here.txt', fileName: 'start here.txt' },
    { url: '/bbcswebdav/xid-1?x=1&y=2', fileName: '作业 5.pdf' },
    { url: '/bbcswebdav/xid-2', fileName: 'starter.zip' },
  ]);
});

test('only file links on the configured school origin are passed to the reader', () => {
  const urls = ['https://foreign.example/bbcswebdav/key', '//foreign.example/bbcswebdav/key',
    'https://user@learn.example.edu/bbcswebdav/key', '/bbcswebdav/../other', '/not-a-file'];
  const body = urls.map(url => `<a href="${url}">file</a>`).join('') +
    '<embed src="/bbcswebdav/100%.txt">';
  assert.deepEqual(embeddedContentFiles({ id: '1', body: { rawText: body } }, origin),
    [{ url: '/bbcswebdav/100%.txt', fileName: '100%.txt' }]);
  assert.deepEqual(embeddedContentFiles({ id: '1' }, origin), []);
});
