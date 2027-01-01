import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { RequestListener } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../src/app.js';
import { createToken } from '../src/auth.js';
import { Database, migrate } from '../src/db.js';
import { startWorker, workOne } from '../src/worker.js';
import { pollOne, rssConcurrency, subscribeFeed } from '../src/feeds.js';
import type { Source } from '../src/feeds.js';
import type { Item } from '../src/items.js';
import { createRustRssClaim } from './support/rss-rust.js';

const lastModified = 'Wed, 21 Oct 2015 07:28:00 GMT';
const runner = process.env.SNATCH_TEST_RUST_RSS_WORKER;

async function pollDatabase(t: TestContext, fileBacked = Boolean(runner)) {
  const directory = fileBacked ? await mkdtemp(join(tmpdir(), 'snatch-rss-')) : undefined;
  const path = directory ? join(directory, 'rss.db') : ':memory:';
  const db = new Database(path);
  t.after(async () => {
    await db.end();
    if (directory) await rm(directory, { recursive: true, force: true });
  });
  await migrate(db);
  const claimRss = runner ? createRustRssClaim(db, runner) : undefined;
  return { db, path, claimRss, poll: () => pollOne(db, claimRss) };
}

async function fixture(t: TestContext, listener: RequestListener, bind = '127.0.0.1') {
  const previous = process.env.ALLOW_PRIVATE_FETCH;
  process.env.ALLOW_PRIVATE_FETCH = 'true';
  if (previous !== 'true') t.after(() => {
    if (previous === undefined) delete process.env.ALLOW_PRIVATE_FETCH;
    else process.env.ALLOW_PRIVATE_FETCH = previous;
  });
  const server = createServer(listener).listen(0, bind);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });
  await once(server, 'listening');
  const listen = server.address();
  assert.ok(listen && typeof listen === 'object');
  return 'http://' + (bind === '::1' ? '[::1]' : bind) + ':' + listen.port;
}

test('RSS worker skips saturated hosts, keeps leases exclusive and drains on shutdown', { timeout: 10_000 }, async t => {
  const { db, path, claimRss, poll } = await pollDatabase(t, true);
  const tenantId = randomUUID();
  await db.query('INSERT INTO tenants (tenant_id) VALUES ($1)', [tenantId]);
  const reached = Promise.withResolvers<void>();
  const saturated = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const requests: string[] = [];
  const respond: RequestListener = (req, res) => {
    requests.push(req.url!);
    if (requests.includes('/0') && requests.includes('/1')) saturated.resolve();
    if (requests.length === 4) reached.resolve();
    void release.promise.then(() => {
      res.end('<rss><channel><item><title>' + req.url + '</title></item></channel></rss>');
    });
  };
  const origin = await fixture(t, respond);
  const third = await fixture(t, respond, '::1');
  const alternate = third.replace('[::1]', 'localhost');
  for (const [index, address] of [origin, origin, origin, alternate, third, third].entries()) {
    const source = await subscribeFeed(db, tenantId, new URL(address + '/' + index), 'Local fixture');
    await db.query('UPDATE rss_polls SET available_at = $2 WHERE source_id = $1', [source!.id, new Date(index)]);
  }
  const backlog = Array.from({ length: 150 }, (_, i) => origin + '/backlog-' + i);
  await db.query(
    "INSERT INTO sources (tenant_id, kind, address, title) SELECT $1, 'rss', value, 'Backlog' FROM json_each($2)",
    [tenantId, backlog],
  );
  await db.query(
    "INSERT INTO rss_polls (tenant_id, source_id, available_at) SELECT tenant_id, id, $2 FROM sources WHERE tenant_id = $1 AND title = 'Backlog'",
    [tenantId, new Date(2)],
  );

  const writer = new Database(path);
  const written = Promise.withResolvers<void>();
  const stop = startWorker(db, async () => assert.fail(), {
    interactive: [async () => {
      await saturated.promise;
      await writer.query("INSERT INTO items (tenant_id, id, url, title) VALUES ($1, 'interactive', '', 'Interactive write') ON CONFLICT DO NOTHING", [tenantId]);
      written.resolve();
      return false;
    }],
    maintenance: [], rss: 4, claimRss,
  });

  try {
    await Promise.race([Promise.all([reached.promise, written.promise]), once(t.signal, 'abort')]);
    assert.deepEqual(requests.toSorted(), ['/0', '/1', '/3', '/4']);
    assert.equal((await db.query("SELECT title FROM items WHERE id = 'interactive'")).rows[0]?.title, 'Interactive write');
    let stopped = false;
    const done = stop().then(() => { stopped = true; });
    await setImmediate();
    assert.equal(stopped, false);
    release.resolve();
    await done;
    assert.deepEqual(requests.toSorted(), ['/0', '/1', '/3', '/4']);
    assert.equal((await db.query('SELECT 1 FROM rss_polls WHERE lease_until IS NOT NULL')).rowCount, 0);
    assert.deepEqual((await db.query("SELECT title FROM items WHERE kind = 'rss' ORDER BY title")).rows.map(row => row.title), requests.toSorted());
    assert.equal((await db.query(
      "DELETE FROM sources WHERE tenant_id = $1 AND title = 'Backlog'", [tenantId],
    )).rowCount, backlog.length);

    assert.equal(await poll(), true);
    assert.equal(await poll(), true);
    assert.equal(await poll(), false);
    assert.deepEqual(requests.toSorted(), ['/0', '/1', '/2', '/3', '/4', '/5']);
  } finally {
    saturated.resolve();
    release.resolve();
    await stop();
    await writer.end();
  }
});

test('RSS concurrency accepts the serial fallback and rejects invalid limits', () => {
  assert.equal(rssConcurrency('1'), 1);
  assert.equal(rssConcurrency('8'), 8);
  for (const invalid of ['', '0', '9', '2.5', '4x']) assert.throws(() => rssConcurrency(invalid));
});

test('Node can recover a Rust RSS lease without touching another tenant', { skip: !runner, timeout: 10_000 }, async t => {
  const { db, claimRss } = await pollDatabase(t);
  const origin = await fixture(t, (_req, res) => res.end('<rss><channel><item><title>Recovered</title></item></channel></rss>'));
  const tenantId = randomUUID();
  const otherTenant = randomUUID();
  const sourceId = randomUUID();
  await db.query('INSERT INTO tenants VALUES ($1), ($2)', [tenantId, otherTenant]);
  await db.query(
    "INSERT INTO sources (tenant_id, id, kind, address, title) VALUES ($1, $3, 'rss', $4, 'First'), ($2, $3, 'rss', $4, 'Other')",
    [tenantId, otherTenant, sourceId, origin],
  );
  await db.query('INSERT INTO rss_polls (tenant_id, source_id, available_at) VALUES ($1, $3, $4), ($2, $3, $5)',
    [tenantId, otherTenant, sourceId, new Date(0), new Date('2100-01-01')]);
  assert.equal(await claimRss!({ tenantId: otherTenant, sourceId }), undefined);
  const claimed = await claimRss!({ tenantId, sourceId });
  assert.ok(claimed);
  assert.equal(await pollOne(db), false);
  await db.query('UPDATE rss_polls SET lease_until = $3 WHERE tenant_id = $1 AND source_id = $2', [tenantId, sourceId, new Date(0)]);
  await claimed.finish(undefined);
  assert.equal(await pollOne(db), true);
  assert.deepEqual((await db.query('SELECT tenant_id, title FROM items')).rows, [{ tenant_id: tenantId, title: 'Recovered' }]);
  assert.equal(await pollOne(db), false);
});

test('RSS redirects share the destination host limit across ports', { timeout: 10_000 }, async t => {
  const { db, claimRss } = await pollDatabase(t);
  const tenantId = randomUUID();
  await db.query('INSERT INTO tenants (tenant_id) VALUES ($1)', [tenantId]);

  const redirects = Promise.withResolvers<void>();
  const targetReached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let redirected = 0;
  let active = 0;
  let peak = 0;
  let received = 0;
  const target: RequestListener = (req, res) => {
    peak = Math.max(peak, ++active);
    if (++received === 2) targetReached.resolve();
    void release.promise.then(() => {
      active--;
      res.end('<rss><channel><item><title>' + req.url + '</title></item></channel></rss>');
    });
  };
  const destinations = [await fixture(t, target), await fixture(t, target)];
  const origin = await fixture(t, (req, res) => {
    const index = Number(req.url?.slice(1));
    res.writeHead(302, { location: destinations[index % 2]! + req.url! }).end();
    if (++redirected === 4) redirects.resolve();
  }, '::1');
  for (const [index, host] of ['localhost', 'localhost', '[::1]', '[::1]'].entries()) {
    await subscribeFeed(db, tenantId, new URL(origin.replace('[::1]', host) + '/' + index), 'Local fixture');
  }

  const stop = startWorker(db, async () => assert.fail(), { interactive: [], maintenance: [], rss: 4, claimRss });
  try {
    await Promise.race([Promise.all([redirects.promise, targetReached.promise]), once(t.signal, 'abort')]);
    await delay(100, undefined, { signal: t.signal });
    assert.equal(received, 2);
    const done = stop();
    release.resolve();
    await done;
    assert.equal(peak, 2);
    assert.equal(received, 4);
    assert.equal((await db.query('SELECT title FROM items')).rowCount, 4);
  } finally {
    release.resolve();
    await stop();
  }
});

test('RSS sources, OPML and polling use SQLite', { timeout: 20_000 }, async (t) => {
  const { db, poll } = await pollDatabase(t);
  const app = createApp(db, { singleUser: false, autoLogin: false, allowSignup: false });
  const tenantId = randomUUID();
  const otherTenant = randomUUID();
  await db.query('INSERT INTO tenants (tenant_id) VALUES ($1), ($2)', [tenantId, otherTenant]);
  const { token } = await createToken(db, tenantId, 'reader', 'read_write');
  const { token: other } = await createToken(db, otherTenant, 'other', 'read_write');
  const { token: readOnly } = await createToken(db, tenantId, 'read-only', 'read_only');

  function request(path: string, method = 'GET', body?: object | string, actor = token) {
    const headers = new Headers({ Authorization: 'Bearer ' + actor });
    if (body !== undefined) headers.set('Content-Type', typeof body === 'string' ? 'text/xml' : 'application/json');
    return app.request('/api' + path, { method, headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
  }
  async function subscribe(url: string, title?: string) {
    const result = await request('/feeds', 'POST', { url, title });
    assert.equal(result.status, 201);
    return await result.json() as Source;
  }
  async function schedule(id: string) {
    await db.query('UPDATE rss_polls SET available_at = $3 WHERE tenant_id = $1 AND source_id = $2', [tenantId, id, new Date(0)]);
  }
  async function items(sourceId: string) {
    const response = await request('/items?sourceId=' + sourceId);
    assert.equal(response.status, 200);
    return await response.json() as Item[];
  }

  await t.test('tenant isolation, scoped writes and email settings', async (sub) => {
    const origin = await fixture(sub, (_req, res) => res.end('<rss><channel><title>Remote title</title></channel></rss>'));
    assert.equal((await app.request('/api/feeds')).status, 401);
    assert.equal((await request('/feeds', 'POST', { url: 'https://example.com/feed' }, readOnly)).status, 403);
    assert.equal((await request('/feeds', 'POST', { url: 'https://reader@example.com/feed' })).status, 400);
    const source = await subscribe(origin + '/feeds?q=1&x=2#latest', 'News & "Links"');
    assert.deepEqual(source, {
      id: source.id, kind: 'rss', address: origin + '/feeds?q=1&x=2', title: 'News & "Links"', autoInbox: false, fetchFullContent: false,
    });
    assert.equal((await request('/feeds', 'POST', { url: source.address })).status, 409);
    assert.equal((await request('/feeds/' + source.id, 'PATCH', { autoInbox: true }, other)).status, 404);
    assert.equal((await request('/feeds/' + source.id, 'DELETE', undefined, other)).status, 404);
    assert.deepEqual(await (await request('/feeds', 'GET', undefined, other)).json(), []);

    const emailId = randomUUID();
    await db.query(
      "INSERT INTO sources (tenant_id, id, kind, address, title) VALUES ($1, $2, 'email', 'newsletter@example.com', 'Newsletter')",
      [tenantId, emailId],
    );
    const patch = await request('/feeds/' + emailId, 'PATCH', { autoInbox: true, title: 'My newsletter' });
    assert.equal(patch.status, 200);
    const email = { id: emailId, kind: 'email', address: 'newsletter@example.com', title: 'My newsletter', autoInbox: true, fetchFullContent: false };
    assert.equal((await request('/sources/' + emailId, 'PATCH', { fetchFullContent: true })).status, 404);
    assert.deepEqual(await patch.json(), email);
    assert.deepEqual(await (await request('/feeds', 'GET', undefined, readOnly)).json(), [email, source]);
    assert.equal((await request('/feeds/' + emailId, 'DELETE')).status, 404);

    const exportResponse = await request('/feeds/opml');
    assert.match(exportResponse.headers.get('Content-Type') ?? '', /text\/xml/);
    const exported = await exportResponse.text();
    assert.match(exported, /News &amp; &quot;Links&quot;/);
    assert.match(exported, /q=1&amp;x=2/);
    assert.doesNotMatch(exported, /newsletter@example.com/);
    assert.deepEqual(await (await request('/feeds/opml', 'POST', exported, other)).json(), { imported: 1 });
    assert.deepEqual(await (await request('/feeds/opml', 'POST', exported, other)).json(), { imported: 0 });
    const otherSources = await (await request('/feeds', 'GET', undefined, other)).json() as Source[];
    assert.equal(otherSources[0]?.address, source.address);
    assert.equal(otherSources[0]?.title, source.title);
    assert.equal((await request('/feeds/' + otherSources[0]!.id, 'DELETE', undefined, other)).status, 204);
    assert.equal((await request('/feeds/' + source.id, 'DELETE')).status, 204);
  });

  await t.test('discovers feeds and falls back to the page, linked site or hostname for titles', async (sub) => {
    let privateRequests = 0;
    const origin = await fixture(sub, (req, res) => {
      switch (req.url) {
        case '/start':
          res.writeHead(302, { Location: '/blog/index.html' }).end();
          break;
        case '/blog/index.html':
          res.end('<title>Ignored page title</title><link rel="alternate" type="application/atom+xml" href="atom.xml">');
          break;
        case '/blog/atom.xml':
          res.end('<feed xmlns="http://www.w3.org/2005/Atom"><title type="html">  ' +
            '&lt;b&gt;Field notes &amp;amp; more&lt;/b&gt;&lt;script&gt;ignored&lt;/script&gt; </title></feed>');
          break;
        case '/landing':
          res.end('<title> Landing &amp; News </title><link rel="external ALTERNATE" type="application/rss+xml" href="/untitled">');
          break;
        case '/untitled':
          res.end('<rss><channel/></rss>');
          break;
        case '/blog/rss.xml':
          res.end('<rss><channel><title>  </title><link>homepage</link></channel></rss>');
          break;
        case '/blog/homepage':
          res.end('<title> The Blog </title>');
          break;
        case '/private-page':
          process.env.ALLOW_PRIVATE_FETCH = 'false';
          res.end('<title>Private</title><link rel="alternate" type="application/rss+xml" href="/private-feed">');
          break;
        case '/private-feed':
          privateRequests++;
          res.end('<rss><channel/></rss>');
          break;
        default:
          res.writeHead(404).end();
      }
    });

    const discovered = await subscribe(origin + '/start');
    assert.equal(discovered.address, origin + '/blog/atom.xml');
    assert.equal(discovered.title, 'Field notes & more');
    assert.equal((await request('/feeds', 'POST', { url: origin + '/start' })).status, 409);
    assert.equal((await request('/feeds/' + discovered.id, 'DELETE')).status, 204);

    for (const [path, address, title] of [
      ['/landing', '/untitled', 'Landing & News'],
      ['/blog/rss.xml', '/blog/rss.xml', 'The Blog'],
      ['/untitled', '/untitled', '127.0.0.1'],
    ]) {
      const source = await subscribe(origin + path);
      assert.equal(source.address, origin + address);
      assert.equal(source.title, title);
      assert.equal((await request('/feeds/' + source.id, 'DELETE')).status, 204);
    }

    assert.equal((await request('/feeds', 'POST', { url: origin + '/private-page' })).status, 422);
    assert.equal(privateRequests, 0);
    const sources = await (await request('/feeds')).json() as Source[];
    assert.ok(sources.every(({ kind }) => kind === 'email'));
  });

  await t.test('OPML accepts nested outlines and rejects malformed or oversized documents', async () => {
    const nested = '<opml version="2.0"><body><outline text="Group">' +
      '<outline xmlUrl="https://example.com/atom" text="Nested Atom"/>' +
      '<outline xmlUrl="https://example.com/atom#duplicate" text="Ignored duplicate"/>' +
      '<outline xmlUrl="file:///not-a-feed" text="Ignored URL"/>' +
      '</outline></body></opml>';
    assert.deepEqual(await (await request('/feeds/opml', 'POST', nested)).json(), { imported: 1 });
    assert.equal((await request('/feeds/opml', 'POST', '<opml><body><outline xmlUrl="https://example.com/partial"/>')).status, 400);
    assert.equal((await request('/feeds/opml', 'POST', '<!DOCTYPE opml><opml><body/></opml>')).status, 400);
    assert.equal((await request('/feeds/opml', 'POST', '<opml><body>' + '<outline>'.repeat(50) + '</outline>'.repeat(50) + '</body></opml>')).status, 400);
    assert.equal((await request('/feeds/opml', 'POST', ' '.repeat(512 * 1024 + 1))).status, 413);
    const sources = await (await request('/feeds')).json() as Source[];
    const rss = sources.filter(({ kind }) => kind === 'rss');
    assert.deepEqual(rss.map(({ address, title }) => [address, title]), [['https://example.com/atom', 'Nested Atom']]);
    assert.equal((await request('/feeds/' + rss[0]!.id, 'DELETE')).status, 204);
  });

  await t.test('polling binds validators to the final URL, dedupes and routes newly ingested items', async (sub) => {
    let target = '/rss';
    let mode: 'initial' | 'not-modified' | 'atom' | 'unbound-304' | 'invalid' = 'initial';
    let handleRss: RequestListener | undefined;
    const requests: Array<[string | undefined, string | undefined, string | undefined]> = [];
    const origin = await fixture(sub, (req, res) => {
      requests.push([req.url, req.headers['if-none-match'], req.headers['if-modified-since']]);
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: target });
        res.end();
        return;
      }
      if (handleRss) {
        handleRss(req, res);
        return;
      }
      switch (mode) {
        case 'initial':
          res.writeHead(200, { ETag: '"rss-v1"', 'Last-Modified': lastModified });
          res.end('<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" ' +
            'xmlns:dc="http://purl.org/dc/elements/1.1/"><channel><title><![CDATA[  <b>Daily RSS</b>  ]]></title>' +
            '<item><guid isPermaLink="false">post-1</guid><title>First post</title><link>/one</link>' +
            '<pubDate>Wed, 21 Oct 2015 09:28:00 +0200</pubDate><dc:date>2020-01-01</dc:date>' +
            '<description>Unused teaser</description><content:encoded><![CDATA[' +
            '<p>RSS body</p><img src="/original.jpg" onerror="untrusted"><script>ignored</script>' +
            ']]></content:encoded></item>' +
            '<item><title>Dublin Core</title><pubDate>invalid</pubDate><dc:date>2021-08-31</dc:date></item>' +
            '<item><title>Undated</title><pubDate>invalid</pubDate></item></channel></rss>');
          break;
        case 'not-modified':
        case 'unbound-304':
          res.writeHead(304).end();
          break;
        case 'atom':
          res.writeHead(200, { ETag: '"atom-v1"' });
          res.end('<feed xmlns="http://www.w3.org/2005/Atom" xml:base="/articles/"><title>New Atom title</title>' +
            '<entry><id>post-1</id><title>Duplicate</title><published>2015-10-21T07:28:00Z</published><link href="one"/><content>Old body</content></entry>' +
            '<entry><id>post-2</id><title>Second post</title><link rel="self" href="metadata"/><link href="two"/>' +
            '<published>2025-01-02T03:04:05+08:00</published><updated>2026-06-01T12:00:00Z</updated>' +
            '<content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>Atom body <a href="details">details</a></p></div>' +
            '</content></entry><entry><id>post-3</id><title>Updated only</title><published>2026-02-30T12:00:00Z</published><updated>2025-02-03T04:05:06Z</updated></entry></feed>');
          break;
        case 'invalid':
          res.writeHead(200, { ETag: '"broken"' }).end('<rss><channel><item>');
          break;
      }
    });
    const source = await subscribe(origin + '/redirect');
    assert.equal(source.title, 'Daily RSS');
    assert.deepEqual(requests.splice(0), [['/redirect', undefined, undefined], ['/rss', undefined, undefined]]);
    await db.query('UPDATE sources SET title = address WHERE id = $1', [source.id]);
    await db.query("UPDATE rss_polls SET validator_url = $2, etag = '\"rss-v1\"' WHERE source_id = $1", [source.id, origin + '/rss']);
    const success = await Promise.all([poll(), poll()]);
    assert.deepEqual(success.sort(), [false, true]);
    assert.deepEqual(requests.splice(0), [['/redirect', undefined, undefined], ['/rss', undefined, undefined]]);
    const original = await items(source.id);
    const first = original.find(({ title }) => title === 'First post');
    assert.ok(first);
    assert.equal(first.kind, 'rss');
    assert.equal(first.sourceId, source.id);
    assert.equal(first.url, origin + '/one');
    assert.equal(first.location, 'feed');
    assert.equal(first.isRead, false);
    assert.equal(first.status, 'ready');
    assert.match(first.html, /RSS body/);
    assert.match(first.html, /original\.jpg/);
    assert.doesNotMatch(first.html, /onerror|<script|Unused teaser/);
    assert.match(first.markdown, /RSS body/);
    const sources = async () => await (await request('/feeds')).json() as Source[];
    assert.equal((await sources()).find(({ id }) => id === source.id)?.title, 'Daily RSS');
    const publicationDates = async () => Object.fromEntries((await db.query(
      'SELECT title, published_at FROM items WHERE source_id = $1', [source.id],
    )).rows.map(({ title, published_at }) => [title, published_at?.toISOString() ?? null]));
    assert.deepEqual(await publicationDates(), {
      'First post': '2015-10-21T07:28:00.000Z', 'Dublin Core': '2021-08-31T00:00:00.000Z', Undated: null,
    });
    assert.equal(await poll(), false);
    const secondsUntilPoll = async () => {
      const { rows: [row] } = await db.query<{ available_at: Date }>(
        'SELECT available_at FROM rss_polls WHERE tenant_id = $1 AND source_id = $2',
        [tenantId, source.id],
      );
      assert.ok(row);
      return (row.available_at.getTime() - Date.now()) / 1000;
    };
    assert.ok(await secondsUntilPoll() > 1_795);

    mode = 'not-modified';
    await schedule(source.id);
    assert.equal(await poll(), true);
    assert.deepEqual(requests.splice(0), [['/redirect', undefined, undefined], ['/rss', '"rss-v1"', lastModified]]);
    assert.deepEqual(await items(source.id), original);
    assert.ok(await secondsUntilPoll() > 1_795);

    target = '/atom';
    mode = 'unbound-304';
    await schedule(source.id);
    assert.equal(await poll(), true);
    assert.deepEqual(requests.splice(0), [['/redirect', undefined, undefined], ['/atom', undefined, undefined]]);
    assert.ok(await secondsUntilPoll() > 55 && await secondsUntilPoll() <= 60);
    mode = 'invalid';
    await schedule(source.id);
    assert.equal(await poll(), true);
    assert.ok(await secondsUntilPoll() > 115 && await secondsUntilPoll() <= 120);
    requests.length = 0;

    assert.equal((await request('/feeds/' + source.id, 'PATCH', { autoInbox: true, title: source.address })).status, 200);
    const settings = '/sources/' + source.id;
    assert.equal((await request(settings, 'PATCH', { fetchFullContent: true })).status, 200);
    const configured = await (await request('/sources')).json() as Source[];
    assert.equal(configured.find((entry) => entry.id === source.id)?.fetchFullContent, true);
    await db.query('UPDATE items SET published_at = NULL WHERE tenant_id = $1 AND id = $2', [tenantId, first.id]);
    mode = 'atom';
    await schedule(source.id);
    await db.query(
      'UPDATE rss_polls SET lease_token = $2, lease_until = $3 WHERE source_id = $1',
      [source.id, randomUUID(), new Date(0)],
    );
    assert.equal(await poll(), true);
    assert.deepEqual(requests.splice(0), [['/redirect', undefined, undefined], ['/atom', undefined, undefined]]);
    const documents = await items(source.id);
    assert.deepEqual(documents.map(({ title, location }) => [title, location]).sort(), [
      ['Dublin Core', 'feed'], ['First post', 'feed'], ['Second post', 'inbox'], ['Undated', 'feed'], ['Updated only', 'inbox'],
    ]);
    assert.equal((await sources()).find(({ id }) => id === source.id)?.title, source.address);
    const dates = await publicationDates();
    assert.equal(dates['First post'], '2015-10-21T07:28:00.000Z');
    assert.equal(dates['Second post'], '2025-01-01T19:04:05.000Z');
    assert.equal(dates['Updated only'], '2025-02-03T04:05:06.000Z');
    const unlinked = documents.find(({ title }) => title === 'Updated only');
    assert.equal(unlinked?.url, '');
    assert.equal((await request('/items/' + unlinked.id + '/full-content', 'POST')).status, 404);
    const second = documents.find(({ title }) => title === 'Second post');
    assert.equal(second?.url, origin + '/articles/two');
    assert.ok(second?.html.includes(origin + '/articles/details'));
    const detail = async () => await (await request('/items/' + second.id)).json() as Item & { fullContentStatus: string; fullHtml: string };
    assert.equal((await detail()).fullContentStatus, 'pending');
    const calls: unknown[] = [];
    assert.ok(await workOne(db, async (...args) => {
      calls.push(args);
      return { status: 'ready', title: 'Extracted', html: '<p>Original</p>', markdown: 'Original' };
    }));
    assert.deepEqual(calls, [[second.url, false]]);
    assert.deepEqual(await detail(), { ...second, fullContentStatus: 'ready', fullHtml: '<p>Original</p>', fullMarkdown: 'Original' });
    assert.equal(await workOne(db, async () => assert.fail()), false);
    assert.equal((await request(settings, 'PATCH', { fetchFullContent: false })).status, 200);
    assert.equal((await sources()).find((entry) => entry.id === source.id)?.fetchFullContent, false);

    mode = 'invalid';
    await schedule(source.id);
    assert.equal(await poll(), true);
    assert.deepEqual(requests.splice(0), [['/redirect', undefined, undefined], ['/atom', '"atom-v1"', undefined]]);
    assert.ok(await secondsUntilPoll() > 55 && await secondsUntilPoll() <= 60);

    // Reclaim a lease while the original request still has a response pending.
    const started = Promise.withResolvers<void>();
    let release: (() => void) | undefined;
    handleRss = (_req, res) => {
      release = () => res.end('<rss><channel><item><title>Stale result</title></item></channel></rss>');
      started.resolve();
    };
    await schedule(source.id);
    const stale = poll();
    await started.promise;
    try {
      assert.equal(await poll(), false);
      await db.query('UPDATE rss_polls SET lease_until = $2 WHERE source_id = $1', [source.id, new Date(0)]);
      handleRss = undefined;
      mode = 'atom';
      assert.equal(await poll(), true);
    } finally {
      release?.();
      await stale;
    }
    assert.deepEqual(await items(source.id), documents);
    assert.equal((await request('/feeds/' + source.id, 'DELETE')).status, 204);
    assert.equal(await poll(), false);
    assert.equal((await request('/items/' + first.id)).status, 200);
  });
});
