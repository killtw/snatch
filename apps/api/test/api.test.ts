import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../src/app.js';
import { createToken, seedAdmin } from '../src/auth.js';
import { Database, migrate } from '../src/db.js';
import { createRustIngestionClaim } from './support/ingestion-rust.js';
import type { Item } from '../src/items.js';
import { workOne, type Ingest } from '../src/worker.js';

const config = { singleUser: false, autoLogin: false, allowSignup: true };
const password = 'fixture-password';
const url = 'https://example.com/article';
const ready = { status: 'ready', title: 'Retrieved title', html: '<p>Retrieved article</p>', markdown: 'Retrieved article' } as const;

type App = ReturnType<typeof createApp>;

function request(app: App, path: string, options: { method?: string; body?: object; cookie?: string; token?: string } = {}) {
  const headers = new Headers();
  if (options.body) headers.set('Content-Type', 'application/json');
  if (options.cookie) headers.set('Cookie', options.cookie);
  if (options.token) headers.set('Authorization', 'Bearer ' + options.token);
  return app.request('/api' + path, {
    method: options.method,
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
}

function session(response: Response): string {
  const header = response.headers.get('Set-Cookie');
  assert.ok(header);
  assert.match(header, /HttpOnly/i);
  assert.match(header, /SameSite=Strict/i);
  return header.split(';')[0]!;
}

async function register(app: App, email: string) {
  const response = await request(app, '/auth/signup', { method: 'POST', body: { email, password } });
  assert.equal(response.status, 201);
  return session(response);
}

async function save(app: App, cookie: string) {
  const response = await request(app, '/items', { method: 'POST', cookie, body: { url } });
  assert.equal(response.status, 201);
  return (await response.json() as { id: string }).id;
}

async function readItem(app: App, cookie: string, id: string) {
  const response = await request(app, '/items/' + id, { cookie });
  assert.equal(response.status, 200);
  return await response.json() as Item;
}

async function ids(response: Response | Promise<Response>) {
  const result = await response;
  assert.equal(result.status, 200);
  return (await result.json() as Item[]).map(({ id }) => id);
}

test('SQLite API and ingestion worker', { timeout: 15_000 }, async (t) => {
  const runner = process.env.SNATCH_TEST_RUST_INGESTION_WORKER;
  const directory = runner && await mkdtemp(join(tmpdir(), 'snatch-api-worker-'));
  const db = new Database(directory ? join(directory, 'test.db') : ':memory:');
  t.after(async () => {
    await db.end();
    if (directory) await rm(directory, { recursive: true, force: true });
  });
  await migrate(db);
  await migrate(db);
  const app = createApp(db, config);
  const claim = runner ? createRustIngestionClaim(db, runner) : undefined;
  const work = (ingest: Ingest, leaseMs?: number) => workOne(db, ingest, leaseMs, claim);

  await t.test('migrations replace the creation-time index with the unread inbox index', async () => {
    const { rows } = await db.query(
      `SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'items'
       AND name IN ('items_tenant_created', 'items_inbox_unread')`,
    );
    assert.deepEqual(rows, [{ name: 'items_inbox_unread' }]);
  });

  await t.test('signup, login, logout and the disabled-signup policy', async () => {
    assert.deepEqual(await (await request(app, '/auth/me')).json(), { user: null, allowSignup: true });
    assert.equal((await request(app, '/items')).status, 401);
    const email = 'reader@example.com';
    const cookie = await register(app, ' Reader@Example.COM ');
    assert.deepEqual(await (await request(app, '/auth/me', { cookie })).json(), { user: { email }, allowSignup: true });
    assert.equal((await request(app, '/auth/signup', { method: 'POST', body: { email, password } })).status, 409);
    assert.equal((await request(app, '/auth/login', { method: 'POST', body: { email, password: 'wrong' } })).status, 401);
    const blocked = await app.request('/api/auth/login', {
      method: 'POST', headers: { Origin: 'https://other.example.com', 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    assert.equal(blocked.status, 403);
    const proxied = await app.request('http://reader.example.com/api/auth/login', {
      method: 'POST',
      headers: { Origin: 'https://reader.example.com', 'X-Forwarded-Proto': 'https', 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    assert.equal(proxied.status, 200);
    assert.match(proxied.headers.get('Set-Cookie') ?? '', /;\s*Secure\b/i);
    const login = await request(app, '/auth/login', { method: 'POST', body: { email, password } });
    assert.equal(login.status, 200);
    const newCookie = session(login);
    assert.notEqual(newCookie, cookie);
    assert.equal((await request(app, '/auth/logout', { method: 'POST', cookie: newCookie })).status, 204);
    assert.deepEqual(await (await request(app, '/auth/me', { cookie: newCookie })).json(), { user: null, allowSignup: true });
    const closed = createApp(db, { ...config, allowSignup: false });
    assert.equal((await request(closed, '/auth/signup', { method: 'POST', body: { email, password } })).status, 403);
  });

  await t.test('login prunes expired sessions and preserves existing valid sessions', async () => {
    const email = 'session-cleanup@example.com';
    const cookie = await register(app, email);
    const expired = await db.query(
      `INSERT INTO sessions (token_hash, tenant_id, user_id, expires_at)
       SELECT $1, tenant_id, id, $3 FROM users WHERE email = $2`,
      [randomUUID(), email, new Date('2000-01-01T00:00:00.000Z')],
    );
    assert.equal(expired.rowCount, 1);

    const login = await request(app, '/auth/login', { method: 'POST', body: { email, password } });
    assert.equal(login.status, 200);
    const remaining = await db.query(
      `SELECT 1 FROM sessions JOIN users ON users.id = sessions.user_id
       WHERE users.email = $1 AND sessions.expires_at <= now()`,
      [email],
    );
    assert.equal(remaining.rowCount, 0);
    assert.deepEqual(await (await request(app, '/auth/me', { cookie })).json(), { user: { email }, allowSignup: true });
  });

  await t.test('operators can provision an account with signup disabled', async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'snatch-create-user-'));
    const databasePath = join(directory, 'test.sqlite');
    const provisionedDb = new Database(databasePath);
    t.after(async () => {
      await provisionedDb.end();
      await rm(directory, { recursive: true, force: true });
    });
    const closed = createApp(provisionedDb, { ...config, allowSignup: false });
    const email = 'provisioned@example.com';
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/create-user.ts', email], {
      env: { DATABASE_PATH: databasePath, SINGLE_USER_MODE: 'false' },
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (data: string) => { stderr += data; });
    child.stdin.end(password + '\n');
    const [code] = await once(child, 'close');
    assert.equal(code, 0, stderr);
    const login = await request(closed, '/auth/login', { method: 'POST', body: { email, password } });
    assert.equal(login.status, 200);
    assert.deepEqual(await login.json(), { user: { email } });
  });

  await t.test('single-user seed is stable and auto login only applies in single-user mode', async () => {
    const email = 'admin@example.com';
    await seedAdmin(db, { email, password });
    await seedAdmin(db, { email: 'replacement@example.com', password: 'replacement' });
    const single = createApp(db, { ...config, singleUser: true });
    assert.deepEqual(await (await request(single, '/auth/me')).json(), { user: null, allowSignup: false });
    assert.equal((await request(single, '/auth/signup', { method: 'POST', body: { email, password } })).status, 403);
    assert.equal((await request(single, '/auth/login', { method: 'POST', body: { email: 'reader@example.com', password } })).status, 401);
    assert.equal((await request(single, '/auth/login', { method: 'POST', body: { email, password } })).status, 200);
    const auto = createApp(db, { ...config, singleUser: true, autoLogin: true });
    assert.deepEqual(await (await request(auto, '/auth/me')).json(), { user: { email }, allowSignup: false });
    const multi = createApp(db, { ...config, autoLogin: true });
    assert.equal((await request(multi, '/items')).status, 401);
  });

  await t.test('reader changes and literal title and URL search stay within the tenant', async () => {
    const a = await register(app, 'reader-a@example.com');
    const b = await register(app, 'reader-b@example.com');
    assert.equal((await request(app, '/items', { method: 'POST', cookie: a, body: { url: 'file:///fixture' } })).status, 400);
    assert.equal((await request(app, '/items', { method: 'POST', cookie: a, body: { url: 'https://user@example.com/' } })).status, 400);
    const first = await save(app, a);
    const other = await save(app, b);
    assert.deepEqual(await readItem(app, a, first.toUpperCase()), {
      id: first, kind: 'web', sourceId: null, url, title: url, publishedAt: null, status: 'pending', location: 'inbox', isRead: false, progress: 0, tags: [], html: '', markdown: '',
    });
    const path = '/items/' + first;
    assert.equal((await request(app, path, { cookie: b })).status, 404);
    assert.equal((await request(app, path, { method: 'PATCH', cookie: b, body: { progress: 1 } })).status, 404);
    assert.equal((await request(app, path + '/refetch', { method: 'POST', cookie: b })).status, 404);
    assert.equal((await request(app, path + '/paste', { method: 'POST', cookie: b, body: { text: 'outsider' } })).status, 404);
    assert.equal((await request(app, path, { method: 'PATCH', cookie: a, body: { progress: 1.01 } })).status, 400);
    const update = { location: 'feed', tags: ['news', 'news'], isRead: true, progress: 0.5 };
    assert.equal((await request(app, path, { method: 'PATCH', cookie: a, body: update })).status, 200);
    assert.equal((await request(app, path, { method: 'PATCH', cookie: a, body: { location: 'later' } })).status, 200);
    assert.deepEqual(await (await request(app, '/tags', { cookie: a })).json(), ['news']);
    assert.deepEqual(await (await request(app, '/tags', { cookie: b })).json(), []);
    const text = 'Expert guidance on PostgreSQL and Unicode\r\nA <b>literal</b> & \u81fa\u7063\u6b63\u9ad4\u4e2d\u6587';
    assert.equal((await request(app, path + '/paste', { method: 'POST', cookie: a, body: { text } })).status, 200);
    const item = await readItem(app, a, first);
    assert.deepEqual([item.location, item.isRead, item.tags, item.progress, item.status], ['later', true, ['news'], 0.5, 'ready']);
    assert.equal(item.html, '<p>Expert guidance on PostgreSQL and Unicode<br>A &lt;b&gt;literal&lt;/b&gt; &amp; \u81fa\u7063\u6b63\u9ad4\u4e2d\u6587</p>');
    assert.ok(item.markdown.includes('\\<b\\>'));
    await db.query('UPDATE items SET title = $3 WHERE id IN ($1, $2)', [first, other, 'Caf\u00e9 100%_\u81fa\u7063\u6b63\u9ad4 ΟΣ']);
    const search = (q: string, cookie = a) => ids(request(app, '/items?q=' + encodeURIComponent(q), { cookie }));
    assert.deepEqual(await ids(request(app, '/items?location=later&tag=news&q=CAF%C3%89%20100%25_', { cookie: a })), [first]);
    assert.deepEqual(await search('\u6b63\u9ad4'), [first]);
    assert.deepEqual(await search('EXAMPLE.COM/ARTICLE'), [first]);
    assert.deepEqual(await search('Σ'), [first]);
    assert.deepEqual(await search('PostgreSQL'), []);
    assert.deepEqual(await search('100__'), []);
    assert.deepEqual(await search('100%%'), []);
    assert.deepEqual(await search('CAF\u00c9', b), [other]);
    assert.deepEqual(await ids(request(app, '/items?q=&tag=&location=', { cookie: b })), [other]);
    assert.equal((await request(app, '/items/' + other + '/paste', { method: 'POST', cookie: b, body: { text: 'done' } })).status, 200);
  });

  await t.test('unread inbox merges locations with stable publication and title sorting', async () => {
    const tenant = randomUUID();
    const otherTenant = randomUUID();
    await db.query('INSERT INTO tenants (tenant_id) VALUES ($1), ($2)', [tenant, otherTenant]);
    const { token } = await createToken(db, tenant, 'inbox', 'read_write');
    const publishedAt = '2025-04-01T12:00:00.000Z';
    const sourceId = randomUUID();
    await db.query("INSERT INTO sources (tenant_id, id, kind, address, title) VALUES ($1, $2, 'rss', $3, 'Orbit')", [tenant, sourceId, url]);
    async function add(suffix: string, kind: string, title: string, location: string, isRead = false,
      publication: string | null = null, createdAt = '2025-04-02T12:00:00.000Z', tenantId = tenant) {
      const id = '00000000-0000-4000-8000-00000000000' + suffix;
      await db.query('INSERT INTO items (tenant_id, id, kind, source_id, url, title, location, is_read, published_at, created_at, tags) ' +
        'VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)',
      [tenantId, id, kind, kind === 'rss' ? sourceId : null, url, title, location, isRead, publication, createdAt, ['space']]);
      return id;
    }
    const rss = await add('1', 'rss', 'orbit', 'feed', false, publishedAt);
    const web = await add('2', 'web', 'Orbit', 'inbox', false, null, publishedAt);
    const email = await add('3', 'email', 'ALPHA', 'feed');
    const readFeed = await add('4', 'rss', 'Read RSS', 'feed', true);
    await add('5', 'web', 'Read web', 'inbox', true);
    const later = await add('6', 'email', 'Later', 'later');
    const archived = await add('7', 'web', 'Archived', 'archive');
    const otherId = await add('8', 'web', 'Other tenant', 'inbox', false, null, undefined, otherTenant);
    const list = (query: string) => request(app, '/items?' + query, { token });
    assert.deepEqual(await ids(list('location=inbox')), [email, web, rss]);
    assert.deepEqual(await ids(list('location=inbox&sort=oldest')), [rss, web, email]);
    assert.deepEqual(await ids(list('location=inbox&sort=title&limit=1')), [email]);
    assert.deepEqual(await ids(list('location=inbox&sort=title&limit=1&offset=1')), [rss]);
    assert.deepEqual(await ids(list('location=inbox&sort=title&limit=1&offset=2')), [web]);
    assert.deepEqual(await ids(list('location=inbox&sort=title&limit=1&offset=3')), []);
    assert.deepEqual(await ids(list('location=inbox&tag=space&q=orbit&sourceId=' + sourceId)), [rss]);
    assert.deepEqual(await ids(list('location=feed&sourceId=' + sourceId)), [readFeed, rss]);
    assert.deepEqual(await ids(list('location=later')), [later]);
    assert.deepEqual(await ids(list('location=archive')), [archived]);
    assert.equal((await request(app, '/items/' + otherId, { token })).status, 404);
    const [listing] = await (await list('location=inbox&sort=oldest')).json() as Item[];
    assert.equal(listing?.publishedAt, publishedAt);
    assert.equal(listing?.location, 'feed');
    const opened = await request(app, '/items/' + rss, { token });
    assert.equal(opened.status, 200);
    assert.equal((await opened.json() as Item).publishedAt, publishedAt);
    assert.deepEqual(await ids(list('location=inbox')), [email, web, rss]);
    const triage = (id: string, body: object) => request(app, '/items/' + id, { method: 'PATCH', token, body });
    assert.equal((await triage(rss, { isRead: true })).status, 200);
    assert.equal((await triage(email, { location: 'later' })).status, 200);
    assert.equal((await triage(web, { location: 'archive' })).status, 200);
    assert.deepEqual(await ids(list('location=inbox')), []);
    assert.deepEqual(await ids(list('location=feed')), [readFeed, rss]);
    assert.deepEqual(await ids(list('location=later')), [later, email]);
    assert.deepEqual(await ids(list('location=archive')), [archived, web]);
    const prefix = '讀'.repeat(159);
    const body = prefix + '👨‍👩‍👧‍👦家庭';
    await db.query("WITH RECURSIVE pages(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM pages WHERE n < 101) " +
      "INSERT INTO items (tenant_id, id, url, title, html, markdown) SELECT $1, random_uuid(), $2, 'Page', '<p>Body</p>', $3 FROM pages", [tenant, url, body]);
    assert.equal((await ids(list(''))).length, 100);
    assert.equal((await ids(list('offset=1'))).length, 25);
    const summaries = await (await list('fields=summary&location=inbox')).json() as (Omit<Item, 'html' | 'markdown'> & { preview: string; createdAt: string })[];
    assert.equal(summaries.length, 100);
    assert.ok(summaries.every((row) => row.title === 'Page' && !('html' in row) && !('markdown' in row)));
    const path = '/items/' + summaries[0]!.id;
    const updated = await (await request(app, path + '?fields=summary', { method: 'PATCH', token, body: { isRead: true } })).json();
    assert.deepEqual(updated, { ...summaries[0], isRead: true });
    const { preview, createdAt, ...metadata } = summaries[0]!;
    assert.equal(preview, prefix);
    assert.ok(Number.isFinite(Date.parse(createdAt)));
    assert.deepEqual(await (await triage(metadata.id, { isRead: true })).json(), { ...metadata, isRead: true, html: '<p>Body</p>', markdown: body });
    for (const query of ['sort=random', 'sort=', 'limit=0', 'limit=101', 'offset=-1', 'offset=1.5']) {
      assert.equal((await list(query)).status, 400, query);
    }
  });

  await t.test('mark all read updates only unread items in the selected Feed or source', async () => {
    const tenant = randomUUID();
    const otherTenant = randomUUID();
    const source = randomUUID();
    const otherSource = randomUUID();
    await db.query('INSERT INTO tenants (tenant_id) VALUES ($1), ($2)', [tenant, otherTenant]);
    await db.query("INSERT INTO sources (tenant_id, id, kind, address, title) VALUES ($1, $3, 'rss', $5, 'One'), " +
      "($1, $4, 'rss', $6, 'Two'), ($2, $3, 'rss', $5, 'One')", [tenant, otherTenant, source, otherSource, url, url + '/two']);
    const { token } = await createToken(db, tenant, 'write', 'read_write');
    const readOnly = await createToken(db, tenant, 'read', 'read_only');
    const outsider = await createToken(db, otherTenant, 'other', 'read_write');
    async function add(title: string, location: Item['location'], sourceId = source, isRead = false, tenantId = tenant) {
      const id = randomUUID();
      await db.query("INSERT INTO items (tenant_id, id, kind, source_id, url, title, location, is_read) VALUES ($1, $2, 'rss', $3, $4, $5, $6, $7)",
        [tenantId, id, sourceId, url, title, location, isRead]);
      return id;
    }
    const archive = await add('Archived reference', 'archive');
    const feed = await add('Feed item', 'feed', otherSource);
    const inbox = await add('Inbox item', 'inbox');
    const later = await add('Later item', 'later');
    const otherLater = await add('Other source later item', 'later', otherSource);
    const previouslyRead = await add('Previously read item', 'feed', source, true);
    const otherFeed = await add('Other tenant feed item', 'feed', source, false, otherTenant);

    const mark = (body?: object, writer?: string) => request(app, '/items/mark-all-read', { method: 'POST', token: writer, body });
    assert.equal((await mark({ location: 'feed' })).status, 401);
    assert.equal((await mark({ location: 'feed' }, readOnly.token)).status, 403);
    for (const body of [undefined, {}, [], { location: 'inbox' }, { sourceId: 'invalid' }, { sourceId: null },
      { location: 'feed', sourceId: source }, { sourceId: source, q: '' }, { location: 'feed', q: '' }]) {
      assert.equal((await mark(body, token)).status, 400, JSON.stringify(body));
    }

    const list = (query: string) => ids(request(app, '/items?' + query, { token }));
    assert.deepEqual(await list('sort=title&sourceId=' + source), [inbox, later, previouslyRead]);
    assert.deepEqual(await list('q=archived%20reference&sourceId=' + source), []);
    assert.deepEqual(await list('location=archive&sourceId=' + source), [archive]);
    assert.deepEqual(await list('q=archived%20reference'), [archive]);

    const assertUpdated = async (body: object, updatedCount: number) => {
      const response = await mark(body, token);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { updatedCount });
    };
    const isRead = async (id: string, reader = token) => {
      const response = await request(app, '/items/' + id, { token: reader });
      assert.equal(response.status, 200);
      return (await response.json() as Item).isRead;
    };
    await assertUpdated({ location: 'feed' }, 1);
    await assertUpdated({ location: 'feed' }, 0);
    assert.deepEqual(await list('location=feed&sort=title'), [feed, previouslyRead]);
    assert.deepEqual(await Promise.all([feed, inbox, later, archive, previouslyRead].map((id) => isRead(id))),
      [true, false, false, false, true]);

    const nextFeed = await add('Source feed item', 'feed');
    await assertUpdated({ sourceId: source }, 3);
    await assertUpdated({ sourceId: source }, 0);
    assert.deepEqual(await list('sort=title&sourceId=' + source), [inbox, later, previouslyRead, nextFeed]);
    assert.deepEqual(await Promise.all([inbox, later, previouslyRead, nextFeed, archive, otherLater].map((id) => isRead(id))),
      [true, true, true, true, false, false]);
    assert.equal(await isRead(otherFeed, outsider.token), false);
  });

  await t.test('PAT is shown once, authorizes its tenant and enforces scope and revocation', async () => {
    const a = await register(app, 'token-a@example.com');
    const b = await register(app, 'token-b@example.com');
    const id = await save(app, a);
    const other = await save(app, b);
    async function create(scope: 'read_only' | 'read_write') {
      const response = await request(app, '/tokens', { method: 'POST', cookie: a, body: { name: scope, scope } });
      assert.equal(response.status, 201);
      return await response.json() as { id: string; token: string };
    }
    const read = await create('read_only');
    const write = await create('read_write');
    assert.ok(read.token.startsWith('snatch_'));
    const names = await (await request(app, '/tokens', { cookie: a })).json() as Array<Record<string, unknown>>;
    assert.equal(names.length, 2);
    assert.ok(names.every((summary) => !('token' in summary) && !('tokenHash' in summary)));
    assert.deepEqual(await ids(request(app, '/items', { token: read.token })), [id]);
    assert.equal((await request(app, '/items/' + other, { token: read.token })).status, 404);
    assert.equal((await request(app, '/items/' + id, { method: 'PATCH', token: read.token, body: { isRead: true } })).status, 403);
    assert.equal((await request(app, '/tokens', { token: write.token })).status, 403);
    const change = await request(app, '/items/' + id, { method: 'PATCH', token: write.token, body: { isRead: true } });
    assert.equal(change.status, 200);
    assert.equal((await readItem(app, a, id)).isRead, true);
    assert.equal((await request(app, '/tokens/' + read.id, { method: 'DELETE', cookie: b })).status, 404);
    assert.equal((await request(app, '/tokens/' + read.id, { method: 'DELETE', cookie: a })).status, 204);
    assert.equal((await request(app, '/items', { token: read.token })).status, 401);
    for (const pair of [[id, a], [other, b]] as const) {
      await request(app, '/items/' + pair[0] + '/paste', { method: 'POST', cookie: pair[1], body: { text: 'done' } });
    }
  });

  await t.test('RSS full content jobs preserve the feed and keep summaries lean', async () => {
    const cookie = await register(app, 'full@example.com');
    const id = randomUUID();
    const path = '/items/' + id + '/full-content';
    const post = (body?: object) => request(app, path, { method: 'POST', cookie, body });
    await db.query(
      "INSERT INTO items (tenant_id, id, url, title, status, html, markdown) " +
      "SELECT tenant_id, $1, $2, 'Feed title', 'ready', '<p>Feed</p>', 'Feed' FROM users WHERE email = 'full@example.com'",
      [id, url],
    );
    assert.equal((await post()).status, 404);
    for (const invalid of ['', 'file:///tmp/article', 'invalid']) {
      await db.query("UPDATE items SET kind = 'rss', url = $2 WHERE id = $1", [id, invalid]);
      assert.equal((await post()).status, 404);
    }
    await db.query('UPDATE items SET url = $2 WHERE id = $1', [id, url]);
    assert.equal((await post({ browserOnly: 'false' })).status, 400);
    const feed = await readItem(app, cookie, id);
    for (const browserOnly of [false, true]) {
      const response = await post({ browserOnly });
      assert.equal(response.status, 202);
      assert.equal((await response.json() as { fullContentStatus: string }).fullContentStatus, 'pending');
      assert.equal((await post()).status, 202);
      const content = browserOnly ? 'Rendered' : 'Extracted';
      const calls: unknown[] = [];
      assert.ok(await work(async (...args) => {
        calls.push(args);
        return { ...ready, html: '<p>' + content + '</p>', markdown: content };
      }));
      assert.deepEqual(calls, [[url, browserOnly]]);
      const cached = { ...feed, fullContentStatus: 'ready', fullHtml: '<p>' + content + '</p>', fullMarkdown: content };
      assert.deepEqual(await readItem(app, cookie, id), cached);
      assert.deepEqual(await (await post()).json(), cached);
    }
    const [summary] = await (await request(app, '/items?fields=summary', { cookie })).json() as Item[];
    assert.ok(summary);
    assert.ok(!('fullHtml' in summary) && !('fullMarkdown' in summary));
    await post({ browserOnly: true });
    await work(async () => ({ ...ready, status: 'blocked' }));
    assert.deepEqual(await readItem(app, cookie, id), {
      ...feed, fullContentStatus: 'blocked', fullHtml: '<p>Rendered</p>', fullMarkdown: 'Rendered',
    });
  });

  await t.test('worker claims once, records blocked results and honors browser-only refetch', async () => {
    const cookie = await register(app, 'worker@example.com');
    const id = await save(app, cookie);
    const signals = Promise.withResolvers<void>();
    const completed = Promise.withResolvers<typeof ready>();
    const initial = work(async (jobUrl, browserOnly) => {
      signals.resolve();
      assert.deepEqual([jobUrl, browserOnly], [url, false]);
      return completed.promise;
    });
    await signals.promise;
    try {
      assert.equal(await work(async () => ready), false);
    } finally {
      completed.resolve(ready);
    }
    await initial;
    const path = '/items/' + id;
    assert.equal((await readItem(app, cookie, id)).markdown, ready.markdown);
    assert.equal((await request(app, path + '/refetch', { method: 'POST', cookie })).status, 202);
    assert.equal((await readItem(app, cookie, id)).status, 'pending');
    await work(async (jobUrl, browserOnly) => {
      assert.deepEqual([jobUrl, browserOnly], [url, true]);
      return { status: 'blocked', title: '', html: '', markdown: '' };
    });
    const item = await readItem(app, cookie, id);
    assert.deepEqual([item.status, item.title, item.markdown], ['blocked', ready.title, ready.markdown]);
  });

  await t.test('expired work is reclaimed and stale output cannot overwrite newer work or manual paste', async () => {
    const cookie = await register(app, 'recovery@example.com');
    const id = await save(app, cookie);
    const signals = Promise.withResolvers<void>();
    const completed = Promise.withResolvers<typeof ready>();
    const stale = work(async () => {
      signals.resolve();
      return completed.promise;
    }, 10);
    await signals.promise;
    try {
      await delay(30);
      assert.equal(await work(async () => ({ ...ready, markdown: 'Reclaimed content' })), true);
    } finally {
      completed.resolve(ready);
    }
    await stale;
    assert.equal((await readItem(app, cookie, id)).markdown, 'Reclaimed content');

    const path = '/items/' + id;
    await request(app, path + '/refetch', { method: 'POST', cookie });
    const started = Promise.withResolvers<void>();
    const refetched = Promise.withResolvers<typeof ready>();
    const inFlight = work(async () => {
      started.resolve();
      return refetched.promise;
    });
    await started.promise;
    try {
      assert.equal((await request(app, path + '/paste', { method: 'POST', cookie, body: { text: 'Manual article' } })).status, 200);
    } finally {
      refetched.resolve(ready);
    }
    await inFlight;
    const item = await readItem(app, cookie, id);
    assert.deepEqual([item.status, item.markdown, item.html], ['ready', 'Manual article', '<p>Manual article</p>']);
    assert.equal(await work(async () => ready), false);
  });
});
