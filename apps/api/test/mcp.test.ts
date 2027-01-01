import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.js';
import { createSession, createToken, revokeToken, seedAdmin, signup } from '../src/auth.js';
import { cleanDeletedBook } from '../src/mcp-items.js';
import { createRustBookCleanupQueue } from './support/book-cleanup-rust.js';
import { Database, migrate } from '../src/db.js';

const config = { singleUser: false, autoLogin: false, allowSignup: true };
const cleanupRunner = process.env.SNATCH_TEST_RUST_BOOK_CLEANUP_WORKER;
const password = 'synthetic-mcp-test-password';
const readTools = ['get_item', 'list_feeds', 'list_items', 'list_tags', 'search_items'];
const writeTools = ['delete_item', 'save_url', 'subscribe_feed', 'unsubscribe_feed', 'update_item'];
const articleUrl = 'https://example.com/birch';
const feedUrl = 'https://example.com/feed';
type Args = Record<string, unknown>;
type Identified = { id: string };

async function success<T = Args>(client: Client, name: string, args: Args = {}): Promise<T> {
  const response = await client.callTool({ name, arguments: args });
  assert.ok(!response.isError, JSON.stringify(response.content));
  assert.ok(response.structuredContent);
  return response.structuredContent as T;
}

async function failure(client: Client, name: string, args: Args, message: RegExp) {
  const response = await client.callTool({ name, arguments: args });
  assert.equal(response.isError, true);
  assert.match(JSON.stringify(response.content), message);
}

test('MCP Streamable HTTP against SQLite', { timeout: 15_000 }, async (t) => {
  const storage = await mkdtemp(join(tmpdir(), 'snatch-mcp-'));
  const db = new Database(cleanupRunner ? join(storage, 'fixture.db') : ':memory:');
  t.after(() => db.end());
  await migrate(db);
  const previousStorage = process.env.STORAGE_DIR;
  process.env.STORAGE_DIR = storage;
  t.after(async () => {
    if (previousStorage === undefined) delete process.env.STORAGE_DIR;
    else process.env.STORAGE_DIR = previousStorage;
    await rm(storage, { recursive: true, force: true });
  });

  async function listen(appConfig = config) {
    const app = createApp(db, appConfig);
    const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    t.after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
    return new URL('http://127.0.0.1:' + (server.address() as AddressInfo).port + '/mcp');
  }

  const endpoint = await listen();
  async function connect(token: string) {
    const client = new Client({ name: 'mcp-integration-test', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { Authorization: 'Bearer ' + token } } });
    t.after(() => client.close());
    await client.connect(transport);
    assert.equal(transport.sessionId, undefined);
    return client;
  }

  const primary = (await signup(db, { email: 'primary@example.test', password }))!;
  const other = (await signup(db, { email: 'other@example.test', password }))!;
  const rw = await createToken(db, primary.tenantId, 'MCP writer', 'read_write');
  const ro = await createToken(db, primary.tenantId, 'MCP reader', 'read_only');
  const otherRw = await createToken(db, other.tenantId, 'other writer', 'read_write');
  const writer = await connect(rw.token);
  const reader = await connect(ro.token);
  const otherWriter = await connect(otherRw.token);
  const session = await createSession(db, primary);

  await t.test('requires a PAT on every request and validates HTTP headers', async () => {
    const headers = { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' };
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const autoLogin = await listen({ singleUser: true, autoLogin: true, allowSignup: false });
    await seedAdmin(db, { email: 'admin@example.test', password });
    assert.equal((await fetch(new URL('/api/items', autoLogin))).status, 200);
    const request = (headers: Record<string, string>, url = endpoint) => fetch(url, { method: 'POST', headers, body });
    assert.equal((await request(headers, autoLogin)).status, 401);
    const cookieOnly = await request({ ...headers, Cookie: 'snatch_session=' + session });
    assert.equal(cookieOnly.status, 401);
    assert.equal(cookieOnly.headers.get('WWW-Authenticate'), 'Bearer');
    assert.equal((await request({ ...headers, Authorization: 'Bearer invalid', Cookie: 'snatch_session=' + session })).status, 401);
    assert.equal((await request({ ...headers, Authorization: 'Bearer ' + session })).status, 401);
    assert.equal((await request({ ...headers, Authorization: 'Bearer ' + rw.token }, autoLogin)).status, 401);
    const admin = await db.query<{ tenantId: string }>('SELECT tenant_id AS "tenantId" FROM single_user_admin');
    const adminPat = await createToken(db, admin.rows[0]!.tenantId, 'Admin PAT', 'read_only');
    assert.equal((await request({ ...headers, Authorization: 'Bearer ' + adminPat.token }, autoLogin)).status, 200);
    const authed = { ...headers, Authorization: 'Bearer ' + rw.token };
    for (const Origin of ['https://other.example.test', 'null']) assert.equal((await request({ ...authed, Origin })).status, 403);
    const sameOrigin = await request({ ...authed, Origin: endpoint.origin, 'Content-Type': 'application/json; charset=utf-8' });
    assert.equal(sameOrigin.status, 200);
    assert.equal(sameOrigin.headers.get('Mcp-Session-Id'), null);
    assert.equal(sameOrigin.headers.get('Cache-Control'), 'no-store');
    const proxiedOrigin = 'https://' + endpoint.host;
    assert.equal((await request({ ...authed, Origin: proxiedOrigin, 'X-Forwarded-Proto': 'https' })).status, 200);
    assert.equal((await request({ ...authed, 'Content-Type': 'text/plain' })).status, 415);
    assert.equal((await request({ ...authed, Accept: 'application/json' })).status, 406);
    const oversized = await fetch(endpoint, { method: 'POST', headers: authed, body: body.padEnd(65_537, ' ') });
    assert.equal(oversized.status, 413);
    for (const method of ['GET', 'DELETE']) {
      const response = await fetch(endpoint, { method, headers: authed });
      assert.equal(response.status, 405);
      assert.equal(response.headers.get('Allow'), 'POST');
    }
    const temporary = await createToken(db, primary.tenantId, 'revocable', 'read_only');
    assert.equal((await request({ ...headers, Authorization: 'Bearer ' + temporary.token })).status, 200);
    await revokeToken(db, primary.tenantId, temporary.id);
    assert.equal((await request({ ...headers, Authorization: 'Bearer ' + temporary.token })).status, 401);
  });

  const { id: itemId } = await success<Identified>(writer, 'save_url', { url: articleUrl });
  const { id: otherItemId } = await success<Identified>(otherWriter, 'save_url', { url: articleUrl });
  const { id: feedId } = await success<Identified>(writer, 'subscribe_feed', { url: feedUrl, title: 'Birch feed' });
  const { id: otherFeedId } = await success<Identified>(otherWriter, 'subscribe_feed', { url: feedUrl, title: 'Other birch feed' });
  await db.query("UPDATE items SET status = 'ready', html = '<p>private HTML</p>', markdown = $3 WHERE tenant_id = $1 AND id = $2",
    [primary.tenantId, itemId, 'A\u{1f332}B\u95b1\u8b80Z']);
  await success(otherWriter, 'update_item', { id: otherItemId, addTags: ['other-tag'] });

  await t.test('advertises ten tools and enforces scopes on all mutations', async () => {
    const { tools } = await reader.listTools();
    assert.deepEqual(tools.filter(({ annotations }) => annotations?.readOnlyHint).map(({ name }) => name).sort(), readTools);
    assert.deepEqual(tools.filter(({ annotations }) => !annotations?.readOnlyHint).map(({ name }) => name).sort(), writeTools);
    await failure(reader, 'save_url', { url: 'https://example.com/denied' }, /read_write PAT/);
    await failure(reader, 'update_item', { id: itemId, location: 'archive', addTags: ['denied'] }, /read_write PAT/);
    await failure(reader, 'delete_item', { id: itemId }, /read_write PAT/);
    await failure(reader, 'subscribe_feed', { url: 'https://example.com/denied-feed' }, /read_write PAT/);
    await failure(reader, 'unsubscribe_feed', { id: feedId }, /read_write PAT/);
    const item = await success(reader, 'get_item', { id: itemId });
    assert.deepEqual({ location: item.location, tags: item.tags }, { location: 'inbox', tags: [] });
    assert.deepEqual((await success<{ items: Identified[] }>(reader, 'list_items')).items.map(({ id }) => id), [itemId]);
    assert.deepEqual((await success<{ feeds: Identified[] }>(reader, 'list_feeds')).feeds.map(({ id }) => id), [feedId]);
  });

  await t.test('returns scoped, bounded lists and Unicode chunks', async () => {
    const original = await success(reader, 'get_item', { id: itemId, limit: 2 });
    assert.equal(original.markdown, 'A\u{1f332}');
    assert.equal(original.totalCharacters, 6);
    assert.equal(original.publishedAt, null);
    assert.equal('html' in original, false);
    assert.equal(original.nextOffset, 2);
    const next = await success(reader, 'get_item', { id: itemId, offset: original.nextOffset });
    assert.equal(next.markdown, 'B\u95b1\u8b80Z');
    assert.equal(next.nextOffset, null);
    await failure(reader, 'get_item', { id: itemId, limit: 16_001 }, /invalid/i);
    await failure(reader, 'get_item', { id: otherItemId }, /Item not found/);
    await failure(reader, 'list_items', { limit: 101 }, /invalid/i);
    const search = (q: string) => success<{ items: Identified[] }>(reader, 'search_items', { q });
    const { items } = await search('EXAMPLE.COM/BIRCH');
    assert.deepEqual((await search('\u95b1\u8b80')).items, []);
    assert.deepEqual((await search('%_')).items, []);
    assert.deepEqual(items.map(({ id }) => id), [itemId]);
    assert.equal('markdown' in items[0]!, false);
    assert.equal('html' in items[0]!, false);
    const { id: newerId } = await success<Identified>(writer, 'save_url', { url: 'https://example.com/newer' });
    const first = await success(reader, 'list_items', { limit: 1, location: 'inbox' });
    assert.deepEqual((first.items as Identified[]).map(({ id }) => id), [newerId]);
    assert.equal(first.nextOffset, 1);
    const second = await success(reader, 'list_items', { limit: 1, offset: first.nextOffset });
    assert.deepEqual((second.items as Identified[]).map(({ id }) => id), [itemId]);
    assert.equal(second.nextOffset, null);
    assert.deepEqual(await success(reader, 'list_tags'), { tags: [], nextOffset: null });
    await failure(writer, 'save_url', { url: 'https://user@example.com/' }, /without credentials/);
    await failure(writer, 'subscribe_feed', { url: feedUrl }, /already subscribed/);
    await failure(writer, 'subscribe_feed', { url: new URL('/api/health', endpoint).href }, /Unable to find an RSS or Atom feed/);
  });

  await t.test('serializes tag mutations and keeps tenant writes separate', async () => {
    const update = await success(writer, 'update_item', { id: itemId, addTags: ['base', 'removed'], location: 'later', isRead: true });
    assert.deepEqual(update, { id: itemId, tags: ['base', 'removed'], location: 'later', isRead: true, publishedAt: null });
    await Promise.all([
      success(writer, 'update_item', { id: itemId, addTags: ['alpha'], removeTags: ['removed'] }),
      success(writer, 'update_item', { id: itemId, addTags: ['beta', 'base'] }),
    ]);
    const first = await success(reader, 'list_tags', { limit: 2 });
    assert.deepEqual(first, { tags: ['alpha', 'base'], nextOffset: 2 });
    assert.deepEqual(await success(reader, 'list_tags', { offset: first.nextOffset }), { tags: ['beta'], nextOffset: null });
    const filtered = await success<{ items: Identified[] }>(reader, 'search_items', { q: 'birch', tag: 'beta', location: 'later' });
    assert.deepEqual(filtered.items.map(({ id }) => id), [itemId]);
    await failure(writer, 'update_item', { id: otherItemId, location: 'archive' }, /Item not found/);
    await failure(writer, 'delete_item', { id: otherItemId }, /Item not found/);
    await failure(writer, 'unsubscribe_feed', { id: otherFeedId }, /Feed not found/);
    assert.equal((await success(otherWriter, 'get_item', { id: otherItemId })).location, 'inbox');
    await success(writer, 'delete_item', { id: itemId });
    await failure(reader, 'get_item', { id: itemId }, /Item not found/);
    assert.equal((await success(otherWriter, 'get_item', { id: otherItemId })).id, otherItemId);
    await success(writer, 'unsubscribe_feed', { id: feedId });
    assert.deepEqual(await success(reader, 'list_feeds'), { feeds: [], nextOffset: null });
    const otherFeeds = await success<{ feeds: Identified[] }>(otherWriter, 'list_feeds');
    assert.deepEqual(otherFeeds.feeds.map(({ id }) => id), [otherFeedId]);
  });

  await t.test('paginates and triages unified unread items across item kinds', async () => {
    const publishedAt = '2025-04-01T12:00:00.000Z';
    async function add(suffix: string, tenantId: string, kind: string, title: string, location: string, publication: string | null, isRead = false) {
      const id = '00000000-0000-4000-8000-00000000000' + suffix;
      await db.query('INSERT INTO items (tenant_id, id, kind, url, title, location, published_at, created_at, is_read, tags) ' +
        "VALUES ($1, $2, $3, $4, $5, $6, $7, '2025-04-02T12:00:00.000Z', $8, $9)",
      [tenantId, id, kind, articleUrl, title, location, publication, isRead, ['inbox-fixture']]);
      return id;
    }
    const rss = await add('1', primary.tenantId, 'rss', 'birch', 'feed', publishedAt);
    const email = await add('2', primary.tenantId, 'email', 'Birch', 'inbox', null);
    const read = await add('3', primary.tenantId, 'rss', 'Birch read', 'feed', null, true);
    const later = await add('4', primary.tenantId, 'rss', 'Birch later', 'later', null);
    const archived = await add('5', primary.tenantId, 'email', 'Birch archived', 'archive', null);
    await add('6', other.tenantId, 'email', 'Birch outsider', 'inbox', null);
    type ItemPage = { items: Array<Identified & { publishedAt: string | null; location: string }>; nextOffset: number | null };
    const scope = { location: 'inbox', tag: 'inbox-fixture' };
    const list = (args: Args = {}) => success<ItemPage>(reader, 'list_items', { ...scope, ...args });
    const ids = (page: ItemPage) => page.items.map(({ id }) => id);
    assert.deepEqual(ids(await list()), [email, rss]);
    assert.deepEqual(ids(await list({ sort: 'oldest' })), [rss, email]);
    const first = await list({ sort: 'title', limit: 1 });
    assert.deepEqual(ids(first), [rss]);
    assert.equal(first.items[0]?.publishedAt, publishedAt);
    assert.equal(first.items[0]?.location, 'feed');
    assert.equal(first.nextOffset, 1);
    const second = await list({ sort: 'title', limit: 1, offset: first.nextOffset });
    assert.deepEqual(ids(second), [email]);
    assert.equal(second.nextOffset, null);
    assert.deepEqual(ids(await success<ItemPage>(reader, 'search_items', { ...scope, q: 'birch' })), [email, rss]);
    assert.deepEqual(ids(await list({ location: 'feed' })), [read, rss]);
    await failure(reader, 'list_items', { sort: 'random' }, /invalid/i);
    await failure(reader, 'search_items', { q: 'birch', sort: 'oldest' }, /invalid/i);
    assert.equal((await success(reader, 'get_item', { id: rss })).publishedAt, publishedAt);
    assert.deepEqual(ids(await list()), [email, rss]);
    await success(writer, 'update_item', { id: rss, isRead: true });
    await success(writer, 'update_item', { id: email, location: 'later' });
    assert.deepEqual(ids(await list()), []);
    assert.deepEqual(ids(await list({ location: 'feed' })), [read, rss]);
    assert.deepEqual(ids(await list({ location: 'later' })), [later, email]);
    assert.deepEqual(ids(await list({ location: 'archive' })), [archived]);
  });

  await t.test('reads ebook chunks and removes original and cover only for the requesting tenant', async () => {
    for (const kind of ['pdf', 'epub']) {
      const id = randomUUID();
      const directoryFor = (tenantId: string) => join(storage, 'books', tenantId, id);
      for (const { tenantId } of [primary, other]) {
        await db.query('INSERT INTO items (tenant_id, id, kind, url, title, markdown, status) VALUES ($1, $2, $3, $4, $5, $6, $7)',
          [tenantId, id, kind, '', kind + ' fixture', 'First section\n\nSecond section', 'ready']);
        await db.query('INSERT INTO ebooks (tenant_id, item_id, filename, byte_length, author) VALUES ($1, $2, $3, 1, $4)',
          [tenantId, id, 'fixture.' + kind, tenantId === primary.tenantId ? '\u00c9lodie Writer' : 'Other Author']);
        await mkdir(directoryFor(tenantId), { recursive: true });
        await writeFile(join(directoryFor(tenantId), 'original'), 'stored original');
        await writeFile(join(directoryFor(tenantId), 'cover'), 'stored cover');
      }
      const search = (q: string) => success<{ items: Identified[] }>(reader, 'search_items', { q });
      assert.deepEqual((await search('\u00e9LODIE')).items.map(({ id }) => id), [id]);
      assert.deepEqual((await search('Other Author')).items, []);
      const first = await success(reader, 'get_item', { id, limit: 15 });
      assert.equal(first.kind, kind);
      assert.equal(first.markdown, 'First section\n\n');
      const second = await success(reader, 'get_item', { id, offset: first.nextOffset });
      assert.equal(second.markdown, 'Second section');
      assert.equal(second.nextOffset, null);
      await success(writer, 'delete_item', { id });
      await failure(reader, 'get_item', { id }, /Item not found/);
      assert.equal((await success(otherWriter, 'get_item', { id })).kind, kind);
      await access(join(directoryFor(primary.tenantId), 'original'));
      const queue = cleanupRunner ? createRustBookCleanupQueue(db, cleanupRunner) : undefined;
      assert.equal(await cleanDeletedBook(db, queue), true);
      for (const variant of ['original', 'cover']) {
        await assert.rejects(access(join(directoryFor(primary.tenantId), variant)), { code: 'ENOENT' });
        await access(join(directoryFor(other.tenantId), variant));
      }
    }
  });
});
