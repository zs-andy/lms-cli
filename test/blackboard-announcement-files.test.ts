import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { BlackboardClient, type HttpClient } from '../vendor/blackboard/src/client/index.js';
import { ConfigSchema } from '../vendor/blackboard/src/config.js';
import { BlackboardError } from '../vendor/blackboard/src/lib/errors.js';
import { registerCommsTools } from '../vendor/blackboard/src/tools/comms.js';
import { registerFileTools } from '../vendor/blackboard/src/tools/files.js';
import { resetClient } from '../vendor/blackboard/src/tools/helpers.js';

const origin = 'https://learn.example.edu';
const post = { id: '_post', title: 'Week one', body: { displayText:
  '<a href="/bbcswebdav/old">old-notes.txt</a><a href="/bbcswebdav/new">notes.txt</a>' +
  '<a href="https://external.example/bbcswebdav/private">external.txt</a>' } };

async function fixture(t: TestContext, json: (path: string) => unknown) {
  const dir = await mkdtemp(join(tmpdir(), 'bb-announcement-'));
  const fetched: string[] = [];
  const http = {
    json: async ({ path }: { path: string }) => json(path),
    request: async ({ path }: { path: string }) => {
      fetched.push(path);
      const body = new Response('published handout text', { headers: { 'content-type': 'text/plain' } });
      return { body, headers: body.headers, url: origin + path };
    },
  } as unknown as HttpClient;
  const bb = new BlackboardClient(http, ConfigSchema.parse({ baseUrl: origin, downloadDir: dir }));
  t.mock.method(bb, 'courseName', async () => 'Example');
  resetClient();
  t.mock.method(BlackboardClient, 'create', async () => bb);
  const server = new McpServer({ name: 'fixture', version: '1' });
  registerFileTools(server);
  registerCommsTools(server);
  const client = new Client({ name: 'test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
  t.after(async () => {
    await client.close();
    await server.close();
    resetClient();
    await rm(dir, { recursive: true, force: true });
  });
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: { courseId: '_course', ...args } });
    return { error: !!result.isError, text: (result.content as Array<{ text: string }>)[0]!.text };
  };
  return { call, fetched };
}

test('announcement discovery, name selection and text extraction work through MCP', async t => {
  const { call, fetched } = await fixture(t, path => {
    if (path.endsWith('/announcements')) return { results: [post] };
    if (path.endsWith('/announcements/_post')) return post;
    throw new Error('Unexpected endpoint');
  });
  const listing = await call('bb_announcements', { fullText: false });
  assert.match(listing.text, /\| _course \| _post \| notes\.txt \|/);
  const read = await call('bb_read_file', { announcementId: '_post', fileName: 'notes.txt' });
  assert.equal(read.error, false);
  assert.match(read.text, /published handout text/);
  assert.equal((await call('bb_read_file', { announcementId: '_post', fileName: 'external.txt' })).error, true);
  assert.equal((await call('bb_read_file', { announcementId: '_post', contentId: '_item' })).error, true);
  assert.equal((await call('bb_read_file', {})).error, true);
  assert.deepEqual(fetched, ['/bbcswebdav/new?xythos-download=true']);
});

test('failed folders, partial attachment pages and unvisited branches keep their paths and IDs', async t => {
  const { call } = await fixture(t, path => {
    if (path.endsWith('/ROOT/children')) return { results: [
      { id: '_folder', title: 'Labs', hasChildren: true },
      { id: '_item', title: 'Handouts' }, { id: '_later', title: 'Later' },
    ] };
    if (path.endsWith('/INTERACTIVE/children')) return { results: [] };
    if (path.endsWith('/_folder/children')) throw new BlackboardError('FORBIDDEN', 'private body', { status: 403 });
    if (path.endsWith('/_item/attachments')) return { results: [{ id: 'a', fileName: 'lab.pdf' }], paging: { nextPage: '/page2' } };
    if (path === '/page2') throw new BlackboardError('UPSTREAM', 'private body', { status: 500 });
    if (path.endsWith('/announcements')) return { results: [post] };
    return { results: [] };
  });
  const listing = await call('bb_list_files', { deep: true, maxNodes: 2, announcementLimit: 1 });
  assert.equal(listing.error, false);
  assert.match(listing.text, /lab\.pdf/);
  assert.match(listing.text, /_post \| Week one \| notes\.txt/);
  assert.match(listing.text, /Directory \| Labs \| _folder \| FORBIDDEN \(HTTP 403\)/);
  assert.match(listing.text, /Attachments \| Handouts \| _item \| UPSTREAM \(HTTP 500\)/);
  assert.match(listing.text, /Node limit 2; first unvisited: Later/);
  assert.doesNotMatch(listing.text, /private body/);
});

test('an expired login during file discovery remains an error', async t => {
  const { call } = await fixture(t, () => { throw new BlackboardError('SESSION_EXPIRED', 'sign in'); });
  const listing = await call('bb_list_files', { deep: true });
  assert.equal(listing.error, true);
  assert.match(listing.text, /SESSION_EXPIRED/);
});
