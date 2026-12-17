import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { RequestListener } from 'node:http';
import { test } from 'node:test';
import pg from 'pg';
import { createApp } from '../src/app.js';
import { createToken } from '../src/auth.js';
import { migrate } from '../src/db.js';
import { pollOne } from '../src/feeds.js';
import type { Source } from '../src/feeds.js';
import type { Item } from '../src/items.js';

const connectionString = process.env.TEST_DATABASE_URL;
const skip = connectionString ? false : 'set TEST_DATABASE_URL to a dedicated PostgreSQL database';
const lastModified = 'Wed, 21 Oct 2015 07:28:00 GMT';

test('RSS sources, OPML and polling use PostgreSQL', { timeout: 20_000, skip }, async (t) => {
  const control = new pg.Pool({ connectionString });
  const schema = 'snatch_rss_test_' + randomUUID().replaceAll('-', '');
  const db = new pg.Pool({ connectionString, options: '-c search_path=' + schema + ',public' });
  t.after(async () => {
    await db.end();
    try {
      await control.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally {
      await control.end();
    }
  });
  await control.query('CREATE SCHEMA ' + schema);
  await migrate(db);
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
    await db.query("UPDATE rss_polls SET available_at = now() - interval '1 second' WHERE tenant_id = $1 AND source_id = $2", [tenantId, id]);
  }
  async function items(sourceId: string) {
    const response = await request('/items?sourceId=' + sourceId);
    assert.equal(response.status, 200);
    return await response.json() as Item[];
  }

  await t.test('tenant isolation, scoped writes and email settings', async () => {
    assert.equal((await app.request('/api/feeds')).status, 401);
    assert.equal((await request('/feeds', 'POST', { url: 'https://example.com/feed' }, readOnly)).status, 403);
    assert.equal((await request('/feeds', 'POST', { url: 'https://reader@example.com/feed' })).status, 400);
    const source = await subscribe('https://EXAMPLE.com/feeds?q=1&x=2#latest', 'News & "Links"');
    assert.deepEqual(source, {
      id: source.id, kind: 'rss', address: 'https://example.com/feeds?q=1&x=2', title: 'News & "Links"', autoInbox: false,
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
    const email = { id: emailId, kind: 'email', address: 'newsletter@example.com', title: 'My newsletter', autoInbox: true };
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
    const previous = process.env.ALLOW_PRIVATE_FETCH;
    process.env.ALLOW_PRIVATE_FETCH = 'true';
    sub.after(() => {
      if (previous === undefined) delete process.env.ALLOW_PRIVATE_FETCH;
      else process.env.ALLOW_PRIVATE_FETCH = previous;
    });
    let target = '/rss';
    let mode: 'initial' | 'not-modified' | 'atom' | 'unbound-304' | 'invalid' = 'initial';
    let handleRss: RequestListener | undefined;
    const requests: Array<[string | undefined, string | undefined, string | undefined]> = [];
    const server = createServer((req, res) => {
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
          res.end('<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel>' +
            '<item><guid isPermaLink="false">post-1</guid><title>First post</title><link>/one</link>' +
            '<description>Unused teaser</description><content:encoded><![CDATA[' +
            '<p>RSS body</p><img src="/original.jpg" onerror="untrusted"><script>ignored</script>' +
            ']]></content:encoded></item></channel></rss>');
          break;
        case 'not-modified':
        case 'unbound-304':
          res.writeHead(304).end();
          break;
        case 'atom':
          res.writeHead(200, { ETag: '"atom-v1"' });
          res.end('<feed xmlns="http://www.w3.org/2005/Atom" xml:base="/articles/">' +
            '<entry><id>post-1</id><title>Duplicate</title><link href="one"/><content>Old body</content></entry>' +
            '<entry><id>post-2</id><title>Second post</title><link rel="self" href="metadata"/><link href="two"/>' +
            '<content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>Atom body <a href="details">details</a></p></div>' +
            '</content></entry></feed>');
          break;
        case 'invalid':
          res.writeHead(200, { ETag: '"broken"' }).end('<rss><channel><item>');
          break;
      }
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    sub.after(() => {
      server.closeAllConnections();
      return new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    });
    const listen = server.address();
    assert.ok(listen && typeof listen === 'object');
    const origin = 'http://127.0.0.1:' + listen.port;
    const source = await subscribe(origin + '/redirect');
    const success = await Promise.all([pollOne(db), pollOne(db)]);
    assert.deepEqual(success.sort(), [false, true]);
    assert.deepEqual(requests.splice(0), [['/redirect', undefined, undefined], ['/rss', undefined, undefined]]);
    const [first] = await items(source.id);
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
    assert.equal(await pollOne(db), false);
    const secondsUntilPoll = async () => {
      const { rows: [row] } = await db.query<{ seconds: number }>(
        'SELECT EXTRACT(EPOCH FROM available_at - now())::float AS seconds FROM rss_polls WHERE tenant_id = $1 AND source_id = $2',
        [tenantId, source.id],
      );
      assert.ok(row);
      return row.seconds;
    };
    assert.ok(await secondsUntilPoll() > 1_795);

    mode = 'not-modified';
    await schedule(source.id);
    assert.equal(await pollOne(db), true);
    assert.deepEqual(requests.splice(0), [['/redirect', undefined, undefined], ['/rss', '"rss-v1"', lastModified]]);
    assert.deepEqual(await items(source.id), [first]);
    assert.ok(await secondsUntilPoll() > 1_795);

    target = '/atom';
    mode = 'unbound-304';
    await schedule(source.id);
    assert.equal(await pollOne(db), true);
    assert.deepEqual(requests.splice(0), [['/redirect', undefined, undefined], ['/atom', undefined, undefined]]);
    assert.ok(await secondsUntilPoll() > 55 && await secondsUntilPoll() <= 60);
    mode = 'invalid';
    await schedule(source.id);
    assert.equal(await pollOne(db), true);
    assert.ok(await secondsUntilPoll() > 115 && await secondsUntilPoll() <= 120);
    requests.length = 0;

    assert.equal((await request('/feeds/' + source.id, 'PATCH', { autoInbox: true })).status, 200);
    mode = 'atom';
    await schedule(source.id);
    await db.query(
      "UPDATE rss_polls SET lease_token = gen_random_uuid(), lease_until = now() - interval '1 second' WHERE source_id = $1",
      [source.id],
    );
    assert.equal(await pollOne(db), true);
    assert.deepEqual(requests.splice(0), [['/redirect', undefined, undefined], ['/atom', undefined, undefined]]);
    const documents = await items(source.id);
    assert.deepEqual(documents.map(({ title, location }) => [title, location]).sort(), [['First post', 'feed'], ['Second post', 'inbox']]);
    const second = documents.find(({ title }) => title === 'Second post');
    assert.equal(second?.url, origin + '/articles/two');
    assert.ok(second?.html.includes(origin + '/articles/details'));

    mode = 'invalid';
    await schedule(source.id);
    assert.equal(await pollOne(db), true);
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
    const stale = pollOne(db);
    await started.promise;
    try {
      assert.equal(await pollOne(db), false);
      await db.query("UPDATE rss_polls SET lease_until = now() - interval '1 second' WHERE source_id = $1", [source.id]);
      handleRss = undefined;
      mode = 'atom';
      assert.equal(await pollOne(db), true);
    } finally {
      release?.();
      await stale;
    }
    assert.deepEqual(await items(source.id), documents);
    assert.equal((await request('/feeds/' + source.id, 'DELETE')).status, 204);
    assert.equal(await pollOne(db), false);
    assert.equal((await request('/items/' + first.id)).status, 200);
  });
});
