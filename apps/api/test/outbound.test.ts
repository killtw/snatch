import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { test } from 'node:test';
import { createApp } from '../src/app.js';
import { Database, migrate, transaction } from '../src/db.js';
import { deliverOne } from '../src/outbound.js';
import { createRustOutboundClaim } from './support/outbound-rust.js';

const runner = process.env.SNATCH_TEST_RUST_OUTBOUND_WORKER;
const allEvents = ['item.created', 'item.updated', 'item.archived'];

type CreatedTarget = { id: string; secret: string };
type Delivery = { id: string; event: string; status: string; attempts: number; targetId: string; createdAt: string };
type Received = { body: string; method?: string; url?: string; headers: IncomingHttpHeaders };

test('outbound webhooks use SQLite and deliver signed HTTP requests (' + (runner ? 'Rust' : 'Node') + ')', { timeout: 20_000 }, async (t) => {
  process.env.APP_ENCRYPTION_KEY = randomBytes(32).toString('base64');
  delete process.env.ALLOW_PRIVATE_WEBHOOKS;
  process.env.ALLOW_PRIVATE_FETCH = 'true';

  const dir = runner ? await mkdtemp(join(tmpdir(), 'snatch-outbound-')) : undefined;
  const db = new Database(dir ? join(dir, 'snatch.db') : ':memory:');
  t.after(async () => {
    await db.end();
    if (dir) await rm(dir, { recursive: true, force: true });
  });
  await migrate(db);
  const claim = runner ? createRustOutboundClaim(db, runner) : undefined;
  const deliver = () => deliverOne(db, claim);
  const app = createApp(db, { singleUser: false, autoLogin: false, allowSignup: true });

  const requests: Received[] = [];
  let heldResponse: { onArrival: () => void; release: Promise<void> } | undefined;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ body: Buffer.concat(chunks).toString('utf8'), method: req.method, url: req.url, headers: req.headers });
    if (req.url === '/redirect') res.writeHead(307, { Location: '/should-not-follow' });
    else if (req.url === '/takeover') {
      const held = heldResponse;
      heldResponse = undefined;
      if (held) {
        held.onArrival();
        await held.release;
      }
      res.writeHead(held ? 204 : 503);
    } else res.writeHead(204);
    res.end();
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const origin = 'http://127.0.0.1:' + address.port;

  async function member(email: string) {
    const response = await app.request('/api/auth/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'synthetic fixture password' }),
    });
    assert.equal(response.status, 201);
    const cookie = response.headers.get('Set-Cookie')?.split(';')[0];
    assert.ok(cookie);
    const { rows: [user] } = await db.query<{ tenant_id: string }>('SELECT tenant_id FROM users WHERE email = $1', [email]);
    assert.ok(user);
    return { cookie, tenantId: user.tenant_id };
  }
  const first = await member('webhooks@example.com');
  const other = await member('other@example.com');

  function request(path: string, method = 'GET', body?: object, cookie = first.cookie) {
    const headers = new Headers({ Cookie: cookie });
    if (body !== undefined) headers.set('Content-Type', 'application/json');
    return app.request('/api/outbound' + path, { method, headers, body: JSON.stringify(body) });
  }
  async function createTarget(options: object = {}) {
    const response = await request('/targets', 'POST', { url: origin + '/accept', events: allEvents, ...options });
    assert.equal(response.status, 201);
    const target = await response.json() as CreatedTarget;
    assert.match(target.secret, /^[a-zA-Z0-9_-]{43}$/);
    return target;
  }
  async function insertItem(tenantId: string, kind: string, options: { location?: string; tags?: string[] } = {}, client = db) {
    const id = randomUUID();
    await client.query(
      'INSERT INTO items (tenant_id, id, kind, url, title, tags, location, markdown, html) ' +
      "VALUES ($1, $2, $3, 'https://example.com/item', 'Fixture title', $4, $5, $6, '<p>private HTML</p>')",
      [tenantId, id, kind, options.tags ?? [], options.location ?? 'inbox', 'x'.repeat(300) + ' full text'],
    );
    return id;
  }
  async function deliveries(cookie = first.cookie) {
    const response = await request('/deliveries', 'GET', undefined, cookie);
    assert.equal(response.status, 200);
    return await response.json() as Delivery[];
  }
  async function dueNow(id: string) {
    await db.query('UPDATE outbound_deliveries SET available_at = $2 WHERE id = $1', [id, new Date(Date.now() - 1_000)]);
  }
  function assertSigned(received: Received, id: string, event: string, secret: string) {
    assert.equal(received.method, 'POST');
    assert.equal(received.headers['content-type'], 'application/json');
    assert.equal(received.headers['x-snatch-event'], event);
    assert.equal(received.headers['x-snatch-delivery'], id);
    const timestamp = received.headers['x-snatch-timestamp'];
    assert.equal(typeof timestamp, 'string');
    assert.ok(Math.abs(Date.now() / 1000 - Number(timestamp)) < 20);
    const signed = [id, timestamp, event, received.body].join('.');
    assert.equal(received.headers['x-snatch-signature'], 'sha256=' + createHmac('sha256', secret).update(signed).digest('hex'));
  }

  await t.test('only members manage tenant targets, and private destinations require their own opt-in', async () => {
    assert.equal((await app.request('/api/outbound/targets')).status, 401);
    const token = await app.request('/api/tokens', {
      method: 'POST', headers: { Cookie: first.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'fixture', scope: 'read_write' }),
    });
    assert.equal(token.status, 201);
    const { token: value } = await token.json() as { token: string };
    assert.equal((await app.request('/api/outbound/targets', { headers: { Authorization: 'Bearer ' + value } })).status, 403);
    assert.equal((await request('/targets', 'POST', { url: origin, events: allEvents })).status, 400);
    process.env.ALLOW_PRIVATE_WEBHOOKS = 'true';
    assert.equal((await request('/targets', 'POST', { url: origin, events: ['item.deleted'] })).status, 400);
    assert.equal((await request('/targets', 'POST', { url: origin.replace('http://', 'http://user@'), events: allEvents })).status, 400);
    const target = await createTarget({ tag: 'work', sourceType: 'rss', location: 'later' });
    const originalKey = process.env.APP_ENCRYPTION_KEY!;
    try {
      process.env.APP_ENCRYPTION_KEY = 'invalid';
      assert.equal((await request('/targets', 'POST', { url: origin, events: allEvents })).status, 503);
      assert.equal((await request('/targets/' + target.id + '/rotate', 'POST')).status, 503);
    } finally {
      process.env.APP_ENCRYPTION_KEY = originalKey;
    }
    const path = '/targets/' + target.id;
    assert.deepEqual(await (await request('/targets')).json(), [{
      id: target.id, url: origin + '/accept', events: allEvents, enabled: true, location: 'later', sourceType: 'rss', tag: 'work',
    }]);
    assert.deepEqual(await (await request('/targets', 'GET', undefined, other.cookie)).json(), []);
    assert.equal((await request(path, 'PATCH', { enabled: false }, other.cookie)).status, 404);
    assert.equal((await request(path, 'DELETE', undefined, other.cookie)).status, 404);
    assert.equal((await request(path + '/rotate', 'POST', undefined, other.cookie)).status, 404);
    const patch = await request('/targets/' + target.id.toUpperCase(), 'PATCH', { tag: null, enabled: false });
    assert.equal(patch.status, 200);
    assert.deepEqual(await patch.json(), {
      id: target.id, url: origin + '/accept', events: allEvents, enabled: false, location: 'later', sourceType: 'rss', tag: null,
    });
    assert.equal((await request(path, 'DELETE')).status, 204);
    assert.deepEqual(await (await request('/targets')).json(), []);
  });

  await t.test('filters and rollback apply atomically, and signatures authenticate the exact lightweight payload', async () => {
    const target = await createTarget({ sourceType: 'rss', location: 'later', tag: 'work' });
    const matching = { location: 'later', tags: ['work', 'reading'] };
    const abort = new Error('roll back fixture');
    await assert.rejects(transaction(db, async (client) => {
      await insertItem(first.tenantId, 'rss', matching, client);
      throw abort;
    }), abort);
    assert.deepEqual(await deliveries(), []);
    await insertItem(other.tenantId, 'rss', matching);
    await insertItem(first.tenantId, 'web', matching);
    await insertItem(first.tenantId, 'rss', { ...matching, location: 'inbox' });
    await insertItem(first.tenantId, 'rss', { ...matching, tags: ['reading'] });
    assert.deepEqual(await deliveries(), []);
    const id = await insertItem(first.tenantId, 'rss', matching);
    await db.query('UPDATE items SET location = location WHERE tenant_id = $1 AND id = $2', [first.tenantId, id]);
    const before = await deliveries();
    assert.equal(before.length, 1);
    const queued = before[0]!;
    assert.equal(typeof queued.createdAt, 'string');
    assert.deepEqual(queued, {
      id: queued.id, createdAt: queued.createdAt, event: 'item.created', status: 'pending', attempts: 0, targetId: target.id,
    });
    assert.deepEqual(await deliveries(other.cookie), []);

    const outcome = await Promise.all([deliver(), deliver()]);
    assert.deepEqual(outcome.sort(), [false, true]);
    assert.equal(requests.length, 1);
    assertSigned(requests[0]!, queued.id, 'item.created', target.secret);
    assert.deepEqual(JSON.parse(requests[0]!.body), {
      id, title: 'Fixture title', url: 'https://example.com/item', source_type: 'rss',
      location: 'later', tags: ['work', 'reading'], excerpt: 'x'.repeat(300),
    });
    assert.deepEqual((await deliveries())[0], { ...queued, status: 'delivered', attempts: 1 });

    const rotated = await request('/targets/' + target.id + '/rotate', 'POST');
    assert.equal(rotated.status, 200);
    const { secret } = await rotated.json() as { secret: string };
    assert.notEqual(secret, target.secret);
    await db.query('UPDATE items SET is_read = true WHERE tenant_id = $1 AND id = $2', [first.tenantId, id]);
    const updated = (await deliveries()).find(({ event }) => event === 'item.updated');
    assert.ok(updated);
    assert.equal(await deliver(), true);
    assertSigned(requests[1]!, updated.id, 'item.updated', secret);
    assert.equal((await request('/targets/' + target.id, 'PATCH', { location: 'archive' })).status, 200);
    await db.query("UPDATE items SET location = 'archive' WHERE tenant_id = $1 AND id = $2", [first.tenantId, id]);
    const archived = (await deliveries()).find(({ event }) => event === 'item.archived');
    assert.ok(archived);
    assert.equal((await deliveries()).filter(({ event }) => event === 'item.updated').length, 1);
    assert.equal(await deliver(), true);
    assertSigned(requests[2]!, archived.id, 'item.archived', secret);
    assert.equal(JSON.parse(requests[2]!.body).location, 'archive');
    assert.equal((await request('/targets/' + target.id, 'DELETE')).status, 204);
    assert.equal((await deliveries()).filter(({ targetId }) => targetId === target.id).length, 3);
  });

  await t.test('each item source enqueues, and disabled targets cancel pending sends', async () => {
    const target = await createTarget({ events: ['item.created'] });
    for (const kind of ['web', 'rss', 'email', 'pdf', 'epub']) await insertItem(first.tenantId, kind);
    assert.equal((await deliveries()).filter(({ targetId, status }) => targetId === target.id && status === 'pending').length, 5);
    assert.equal((await request('/targets/' + target.id, 'PATCH', { enabled: false })).status, 200);
    await insertItem(first.tenantId, 'web');
    assert.equal(await deliver(), false);
    assert.equal((await deliveries()).filter(({ targetId, status }) => targetId === target.id && status === 'canceled').length, 5);
  });

  await t.test('expired leases can be reclaimed without exceeding the attempt budget', async () => {
    const target = await createTarget({ events: ['item.created'] });
    await insertItem(first.tenantId, 'web');
    const queued = (await deliveries()).find(({ targetId }) => targetId === target.id)!;
    const started = requests.length;
    await db.query(
      'UPDATE outbound_deliveries SET lease_token = $2, lease_until = $3, attempts = 1 WHERE id = $1',
      [queued.id, randomUUID(), new Date(Date.now() + 60_000)],
    );
    assert.equal(await deliver(), false);
    await db.query('UPDATE outbound_deliveries SET lease_until = $2 WHERE id = $1', [queued.id, new Date(Date.now() - 1_000)]);
    assert.equal(await deliver(), true);
    assert.equal(requests.length, started + 1);
    assertSigned(requests[started]!, queued.id, 'item.created', target.secret);
    assert.deepEqual((await deliveries()).find(({ id }) => id === queued.id), { ...queued, status: 'delivered', attempts: 2 });

    await insertItem(first.tenantId, 'web');
    const exhausted = (await deliveries()).find(({ targetId, status }) => targetId === target.id && status === 'pending')!;
    await db.query(
      'UPDATE outbound_deliveries SET lease_token = $2, lease_until = $3, attempts = 4 WHERE id = $1',
      [exhausted.id, randomUUID(), new Date(Date.now() - 1_000)],
    );
    assert.equal(await deliver(), true);
    assert.equal(requests.length, started + 1);
    assert.deepEqual((await deliveries()).find(({ id }) => id === exhausted.id), { ...exhausted, status: 'failed', attempts: 4 });
    assert.equal((await request('/targets/' + target.id, 'DELETE')).status, 204);
  });

  await t.test('retries are delayed, recheck private policy and never follow a POST redirect', async () => {
    const target = await createTarget({ url: origin + '/redirect', events: ['item.created'] });
    await insertItem(first.tenantId, 'email');
    const started = requests.length;
    const batch = async () => (await deliveries()).find(({ targetId }) => targetId === target.id)!;
    delete process.env.ALLOW_PRIVATE_WEBHOOKS;
    assert.equal(await deliver(), true);
    assert.equal(requests.length, started);
    assert.equal((await batch()).status, 'pending');
    assert.equal((await batch()).attempts, 1);
    assert.equal(await deliver(), false);

    process.env.ALLOW_PRIVATE_WEBHOOKS = 'true';
    const queued = await batch();
    for (let attempt = 2; attempt <= 4; attempt++) {
      await dueNow(queued.id);
      assert.equal(await deliver(), true);
      assert.equal((await batch()).attempts, attempt);
      assert.equal((await batch()).status, attempt === 4 ? 'failed' : 'pending');
      assert.equal(await deliver(), false);
    }
    const sent = requests.slice(started);
    assert.deepEqual(sent.map(({ url }) => url), ['/redirect', '/redirect', '/redirect']);
    for (const received of sent) {
      assert.equal(received.body, sent[0]!.body);
      assertSigned(received, queued.id, 'item.created', target.secret);
    }
    await dueNow(queued.id);
    assert.equal(await deliver(), false);
    assert.equal((await request('/targets/' + target.id, 'DELETE')).status, 204);
  });

  await t.test('both backends reclaim an expired lease and ignore the old HTTP result', { skip: !runner }, async () => {
    const deliverNode = () => deliverOne(db);
    for (const [firstWorker, secondWorker] of [[deliverNode, deliver], [deliver, deliverNode]] as const) {
      const target = await createTarget({ url: origin + '/takeover', events: ['item.created'] });
      await insertItem(first.tenantId, 'web');
      const queued = (await deliveries()).find(({ targetId }) => targetId === target.id)!;
      const start = requests.length;
      const arrived = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      heldResponse = { onArrival: arrived.resolve, release: release.promise };
      const inFlight = firstWorker();
      try {
        await Promise.race([arrived.promise, inFlight.then(() => assert.fail('POST did not reach the fixture'))]);
        assert.equal(await secondWorker(), false);
        await db.query('UPDATE outbound_deliveries SET lease_until = $3 WHERE tenant_id = $1 AND id = $2',
          [first.tenantId, queued.id, new Date(Date.now() - 1_000)]);
        const beforeRetry = Date.now();
        assert.equal(await secondWorker(), true);
        const afterRetry = Date.now();
        release.resolve();
        assert.equal(await inFlight, true);

        const sent = requests.slice(start);
        assert.equal(sent.length, 2);
        assert.equal(sent[0]!.body, sent[1]!.body);
        for (const received of sent) assertSigned(received, queued.id, queued.event, target.secret);
        assert.deepEqual((await deliveries()).find(({ id }) => id === queued.id), { ...queued, status: 'pending', attempts: 2 });
        const { rows: [retry] } = await db.query<{ available_at: Date }>(
          'SELECT available_at FROM outbound_deliveries WHERE tenant_id = $1 AND id = $2', [first.tenantId, queued.id]);
        assert.ok(retry && +retry.available_at >= beforeRetry + 4_000 && +retry.available_at <= afterRetry + 4_000);
        assert.equal((await request('/targets/' + target.id, 'DELETE')).status, 204);
      } finally {
        release.resolve();
        await inFlight;
      }
    }
  });
});

test('idle outbound polling does not launch the Rust executable', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'snatch-outbound-idle-'));
  const db = new Database(join(dir, 'snatch.db'));
  t.after(async () => {
    await db.end();
    await rm(dir, { recursive: true, force: true });
  });
  await migrate(db);
  const executable = join(dir, 'fail-if-launched');
  await writeFile(executable, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  assert.equal(await deliverOne(db, createRustOutboundClaim(db, executable)), false);
});
