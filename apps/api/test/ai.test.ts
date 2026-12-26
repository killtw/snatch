import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import pg from 'pg';
import { workAi } from '../src/ai.js';
import { createApp } from '../src/app.js';
import { createSession, createToken } from '../src/auth.js';
import { migrate } from '../src/db.js';
import { listItemSummaries } from '../src/items.js';
import { workOne } from '../src/worker.js';

const connectionString = process.env.TEST_DATABASE_URL;

test('BYOK with PostgreSQL, pgvector and an OpenAI-compatible HTTP provider', {
  skip: !connectionString && 'set TEST_DATABASE_URL to a dedicated PostgreSQL database with pgvector', timeout: 20_000,
}, async (t) => {
  const previousAllowPrivate = process.env.ALLOW_PRIVATE_FETCH;
  const previousMasterKey = process.env.APP_ENCRYPTION_KEY;
  const masterKey = randomBytes(32).toString('base64');
  process.env.APP_ENCRYPTION_KEY = masterKey;
  t.after(() => {
    if (previousAllowPrivate === undefined) delete process.env.ALLOW_PRIVATE_FETCH;
    else process.env.ALLOW_PRIVATE_FETCH = previousAllowPrivate;
    if (previousMasterKey === undefined) delete process.env.APP_ENCRYPTION_KEY;
    else process.env.APP_ENCRYPTION_KEY = previousMasterKey;
  });
  const schema = 'snatch_ai_' + randomUUID().replaceAll('-', '');
  const control = new pg.Pool({ connectionString });
  const db = new pg.Pool({ connectionString, options: '-c search_path=' + schema + ',public' });
  t.after(async () => {
    await db.end();
    try { await control.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); }
    finally { await control.end(); }
  });
  await control.query('CREATE SCHEMA ' + schema);
  await migrate(db);

  type Call = { url: string; authorization?: string; body: {
    model: string; input?: string; messages?: [{ content: string }, { content: string }];
  } };
  const calls: Call[] = [];
  const requests: Array<(call: Call) => Promise<unknown> | unknown> = [];
  const provider = createServer(async (req, res) => {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const call: Call = { url: req.url!, authorization: req.headers.authorization, body: JSON.parse(Buffer.concat(parts).toString('utf8')) };
    calls.push(call);
    const response = requests.shift();
    if (response) {
      const value = await response(call);
      if (typeof value === 'number') { res.writeHead(value, { Location: '/different-provider' }).end(); return; }
      res.end(JSON.stringify(value));
      return;
    }
    if (call.url.endsWith('/embeddings')) {
      const input = call.body.input ?? '';
      const embedding = input.includes('orthogonal') ? [0, 1] : input.includes('dimension') ? [1, 0, 0] : [1, 0];
      res.end(JSON.stringify({ data: [{ embedding }] }));
      return;
    }
    const instructions = call.body.messages?.[0].content ?? '';
    res.end(JSON.stringify({ choices: [{ message: { content: instructions.startsWith('Suggest') ? '["topic", "topic", "reading"]'
      : instructions.startsWith('Answer') ? 'A fixture answer' : 'A fixture summary' } }] }));
  });
  t.after(() => new Promise<void>((resolve, reject) => provider.close((error) => error ? reject(error) : resolve())));
  await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
  const addr = provider.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = 'http://127.0.0.1:' + addr.port + '/v1';
  const app = createApp(db, { singleUser: false, autoLogin: false, allowSignup: false });
  async function member() {
    const tenantId = randomUUID();
    const userId = randomUUID();
    const email = tenantId + '@example.test';
    await db.query('INSERT INTO tenants VALUES ($1)', [tenantId]);
    await db.query('INSERT INTO users VALUES ($1, $2, $3, $4)', [userId, tenantId, email, 'unused password hash']);
    await db.query('INSERT INTO tenant_members VALUES ($1, $2)', [tenantId, userId]);
    const cookie = 'snatch_session=' + await createSession(db, { tenantId, userId, email });
    return { tenantId, cookie };
  }
  const a = await member();
  const b = await member();
  const token = (await createToken(db, a.tenantId, 'test', 'read_write')).token;
  const readOnly = (await createToken(db, a.tenantId, 'test', 'read_only')).token;

  function request(path: string, method = 'GET', body?: object, cookie = a.cookie) {
    return app.request('/api' + path, {
      method, headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
    });
  }
  async function json<T = unknown>(response: Response | Promise<Response>, status = 200): Promise<T> {
    const res = await response;
    const payload = await res.json();
    assert.equal(res.status, status, JSON.stringify(payload));
    return payload as T;
  }
  async function item(markdown: string, opts: { tenantId?: string; location?: string; sourceId?: string; tag?: string; title?: string; pending?: boolean } = {}) {
    const id = randomUUID();
    await db.query(
      'INSERT INTO items (tenant_id, id, url, title, markdown, location, status, source_id, tags) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
      [opts.tenantId ?? a.tenantId, id, 'https://notes.example.test', opts.title ?? 'Notes', markdown, opts.location ?? 'inbox',
        opts.pending ? 'pending' : 'ready', opts.sourceId ?? null, opts.tag ? [opts.tag] : []],
    );
    return id;
  }
  const key = 'test-fixture-' + randomUUID();
  const settings = { baseUrl, chatModel: 'test-chat', embeddingModel: null, autoSummarize: false, autoTag: false };
  const configPath = '/ai/config';
  const itemPath = (id: string) => '/ai/items/' + id;

  await t.test('config is member-only, tenant scoped and write-only; cross-origin moves require a replacement or clear', async () => {
    await json(request(configPath, 'GET', undefined, ''), 401);
    for (const method of ['GET', 'PUT']) {
      await json(app.request('/api' + configPath, { method, headers: { Authorization: 'Bearer ' + token } }), 403);
    }
    assert.deepEqual(await json(request(configPath)), { baseUrl: '', chatModel: '', embeddingModel: '', autoSummarize: false, autoTag: false, keyConfigured: false });
    process.env.ALLOW_PRIVATE_FETCH = 'false';
    await json(request(configPath, 'PUT', { ...settings, apiKey: key }), 400);
    process.env.ALLOW_PRIVATE_FETCH = 'true';
    await json(request(configPath, 'PUT', { ...settings, baseUrl: baseUrl + '?credential=fixture' }), 400);
    process.env.APP_ENCRYPTION_KEY = '';
    await json(request(configPath, 'PUT', { ...settings, apiKey: key }), 503);
    process.env.APP_ENCRYPTION_KEY = masterKey;
    const saved = { ...settings, embeddingModel: '', keyConfigured: true };
    assert.deepEqual(await json(request(configPath, 'PUT', { ...settings, baseUrl: baseUrl + '/', apiKey: key })), saved);
    const stored = await db.query<{ key_ciphertext: string }>('SELECT key_ciphertext FROM ai_configs WHERE tenant_id = $1', [a.tenantId]);
    assert.ok(stored.rows[0]?.key_ciphertext);
    assert.equal(stored.rows[0].key_ciphertext.includes(key), false);
    await json(request(configPath, 'PUT', { ...settings, baseUrl: baseUrl.replace('127.0.0.1', 'localhost') }), 409);
    assert.deepEqual(await json(request(configPath)), saved);
    const cleared = { baseUrl: null, chatModel: null, embeddingModel: null, autoSummarize: false, autoTag: false };
    const empty = { ...cleared, baseUrl: '', chatModel: '', embeddingModel: '', keyConfigured: false };
    assert.deepEqual(await json(request(configPath, 'PUT', cleared)), empty);
    assert.deepEqual(await json(request(configPath)), empty);
    assert.deepEqual(await json(request(configPath, 'PUT', settings)), { ...saved, keyConfigured: false });
    assert.equal((await json<{ keyConfigured: boolean }>(request(configPath, 'GET', undefined, b.cookie))).keyConfigured, false);
    assert.equal((await json<{ keyConfigured: boolean }>(request(configPath, 'PUT', { ...settings, baseUrl: baseUrl.replace('127.0.0.1', 'localhost'), apiKey: null }))).keyConfigured, false);
    assert.deepEqual(await json(request(configPath, 'PUT', { ...settings, apiKey: key })), saved);

    const [setKey, otherOrigin] = await Promise.all([
      request(configPath, 'PUT', { ...settings, apiKey: key }, b.cookie),
      request(configPath, 'PUT', { ...settings, baseUrl: baseUrl.replace('127.0.0.1', 'localhost') }, b.cookie),
    ]);
    assert.equal(setKey.status, 200);
    assert.ok([200, 409].includes(otherOrigin.status));
    assert.deepEqual(await json(request(configPath, 'GET', undefined, b.cookie)), saved);
  });

  await t.test('manual work sends just the requested action for one article and reuses persisted results', async () => {
    const id = await item('Selected article ' + 'x'.repeat(18_000) + ' beyond the bound');
    const path = itemPath(id);
    await item('Other private article', { tenantId: b.tenantId });
    assert.equal(await workAi(db), false);
    assert.deepEqual(await json(request(path)), { summary: null, tags: [] });
    await json(request(path, 'GET', undefined, b.cookie), 404);
    await json(request(path + '/summary', 'POST', undefined, b.cookie), 404);
    await json(app.request('/api' + path + '/summary', { method: 'POST', headers: { Authorization: 'Bearer ' + readOnly } }), 403);
    assert.equal(calls.length, 0);
    assert.deepEqual(await json(request(path + '/summary', 'POST')), { summary: 'A fixture summary' });
    assert.deepEqual(await json(request(path + '/summary', 'POST')), { summary: 'A fixture summary' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.authorization === 'Bearer ' + key, true);
    assert.equal(calls[0]?.url, '/v1/chat/completions');
    const context = JSON.parse(calls[0]!.body.messages![1].content);
    assert.equal(context.article, 'Selected article ' + 'x'.repeat(15_983));
    const question = 'What is the takeaway?';
    await json(request(path + '/ask', 'POST', { question: ' ' }), 400);
    assert.deepEqual(await json(request(path + '/ask', 'POST', { question })), { answer: 'A fixture answer' });
    assert.equal(JSON.parse(calls.at(-1)!.body.messages![1].content).question, question);
    assert.deepEqual(await json(request(path + '/tags', 'POST')), { tags: ['topic', 'reading'] });
    assert.deepEqual(await json(request(path)), { summary: 'A fixture summary', tags: ['topic', 'reading'] });
    assert.equal(calls.length, 3);
    assert.deepEqual(await json(request(path + '/summary', 'POST', { force: true })), { summary: 'A fixture summary' });
    assert.equal(calls.length, 4);
    const { rows: [row] } = await db.query<{ tags: string[] }>('SELECT tags FROM items WHERE tenant_id = $1 AND id = $2', [a.tenantId, id]);
    assert.deepEqual(row?.tags, []);

    const before = calls.length;
    process.env.APP_ENCRYPTION_KEY = randomBytes(32).toString('base64');
    await json(request(path + '/ask', 'POST', { question }), 503);
    process.env.APP_ENCRYPTION_KEY = masterKey;
    assert.equal(calls.length, before);
    requests.push(() => 307);
    await json(request(path + '/ask', 'POST', { question }), 502);
    assert.equal(calls.length, before + 1);
    requests.push(() => ({ choices: [{ message: { content: key } }] }));
    await json(request(path + '/ask', 'POST', { question }), 502);
  });

  await t.test('only requested Inbox automation runs; duplicate workers share a lease and stale output is discarded', async () => {
    const before = calls.length;
    await json(request(configPath, 'PUT', { ...settings, autoSummarize: true }));
    const feed = await item('Feed article', { location: 'feed' });
    const later = await item('Later article', { location: 'later' });
    const pending = await item('', { pending: true });
    assert.equal(await workAi(db), false);
    assert.equal(calls.length, before);

    const started = Promise.withResolvers<void>();
    const response = Promise.withResolvers<unknown>();
    requests.push(() => { started.resolve(); return response.promise; });
    await json(request('/items/' + feed, 'PATCH', { location: 'inbox' }));
    const task = workAi(db);
    await Promise.race([started.promise, task.then(() => assert.fail('worker did not send an Inbox request'))]);
    try {
      assert.equal(await workAi(db), false);
      await json(request(itemPath(feed) + '/summary', 'POST'), 409);
      await json(request('/items/' + feed, 'PATCH', { location: 'feed' }));
    } finally {
      response.resolve({ choices: [{ message: { content: 'Stale summary' } }] });
      await task;
    }
    assert.deepEqual(await json(request(itemPath(feed))), { summary: null, tags: [] });
    assert.equal(await workAi(db), false);
    assert.equal(calls.length, before + 1);

    await json(request('/items/' + pending + '/paste', 'POST', { text: 'Now ready' }));
    assert.equal(await workAi(db), true);
    assert.equal(await workAi(db), false);
    assert.deepEqual(await json(request(itemPath(pending))), { summary: 'A fixture summary', tags: [] });
    await json(request(configPath, 'PUT', { ...settings, autoTag: true }));
    await json(request('/items/' + later, 'PATCH', { location: 'inbox' }));
    assert.equal(await workAi(db), true);
    assert.equal(await workAi(db), false);
    assert.deepEqual(await json(request(itemPath(later))), { summary: null, tags: ['topic', 'reading'] });
  });

  await t.test('changed content or provider settings invalidate in-flight results', async () => {
    await json(request(configPath, 'PUT', settings));
    const id = await item('Original article');
    const path = itemPath(id);
    async function invalidate(change: () => Promise<unknown>) {
      const started = Promise.withResolvers<void>();
      const response = Promise.withResolvers<unknown>();
      requests.push(() => { started.resolve(); return response.promise; });
      const task = Promise.resolve(request(path + '/summary', 'POST'));
      await Promise.race([started.promise, task.then(() => assert.fail('manual request did not reach provider'))]);
      try {
        await change();
      } finally {
        response.resolve({ choices: [{ message: { content: 'Superseded summary' } }] });
        await json(task, 409);
      }
      assert.deepEqual(await json(request(path)), { summary: null, tags: [] });
    }
    await invalidate(() => json(request('/items/' + id + '/paste', 'POST', { text: 'Updated article' })));
    await db.query("UPDATE items SET kind = 'rss' WHERE id = $1", [id]);
    await json(request('/items/' + id + '/full-content', 'POST'), 202);
    await invalidate(() => workOne(db, async () => ({ status: 'ready', title: '', html: '', markdown: 'Full article' })));
    await invalidate(() => json(request(configPath, 'PUT', { ...settings, chatModel: 'new-chat-model' })));
    assert.deepEqual(await json(request(path + '/summary', 'POST')), { summary: 'A fixture summary' });
    assert.equal(calls.at(-1)?.body.model, 'new-chat-model');
    assert.equal(JSON.parse(calls.at(-1)!.body.messages![1].content).article, 'Full article');
  });

  await t.test('embedding backfill enables ranked results with all filters and lexical fallback', async () => {
    const sourceId = randomUUID();
    await db.query("INSERT INTO sources (tenant_id, id, kind, address, title) VALUES ($1, $2, 'rss', 'https://feeds.example.test/rss', 'Fixture')", [a.tenantId, sourceId]);
    const opts = { sourceId, tag: 'travel', location: 'archive' };
    const both = await item('exoplanet orbit', opts);
    const semantic = await item('Remote world ' + 'z'.repeat(500), opts);
    const lexical = await item('exoplanet orthogonal', opts);
    await item('dimension', opts);
    await item('exoplanet feed', { ...opts, location: 'feed' });
    await item('other source', { ...opts, sourceId: undefined });
    await item('other tag', { ...opts, tag: 'other' });
    await item('exoplanet', { ...opts, sourceId: undefined, tenantId: b.tenantId });
    const query = '/items?location=archive&tag=travel&sourceId=' + sourceId + '&q=exoplanet';
    const ids = async () => (await json(request(query)) as Array<{ id: string }>).map(({ id }) => id);
    assert.deepEqual(await ids(), [lexical, both]);
    const before = calls.length;
    await json(request(configPath, 'PUT', { ...settings, embeddingModel: 'test-embedding' }));
    let count = 0;
    while (await workAi(db)) assert.ok(++count < 30);
    assert.ok(calls.slice(before).every(({ url, body }) => url === '/v1/embeddings' && !body.input?.includes('exoplanet feed')));
    assert.deepEqual(await ids(), [both, lexical, semantic]);
    const [entry] = await listItemSummaries(db, a.tenantId, { ...opts, q: 'exoplanet', location: 'archive' }, { limit: 1, offset: 2 });
    assert.equal(entry?.id, semantic);
    assert.equal(entry.excerpt.length, 400);
    requests.push(() => 502);
    assert.deepEqual(await ids(), [lexical, both]);
    await json(request(configPath, 'PUT', { ...settings, embeddingModel: 'another-model' }));
    assert.deepEqual(await ids(), [lexical, both]);
    await json(request(configPath, 'PUT', settings));
    assert.deepEqual(await ids(), [lexical, both]);
  });

  await t.test('RSS AI follows the available text through fetch, retry and embedding backfill', async () => {
    const id = await item('Feed excerpt');
    await db.query("UPDATE items SET kind = 'rss' WHERE id = $1", [id]);
    const path = itemPath(id);
    const fetchPath = '/items/' + id + '/full-content';
    async function checkChat(expected: string) {
      const before = calls.length;
      await json(request(path + '/summary', 'POST'));
      await json(request(path + '/tags', 'POST'));
      await json(request(path + '/ask', 'POST', { question: 'What happened?' }));
      assert.deepEqual(calls.slice(before).map(({ body }) => JSON.parse(body.messages![1].content).article),
        [expected, expected, expected]);
    }
    await checkChat('Feed excerpt');
    await json(request(fetchPath, 'POST'), 202);
    assert.ok(await workOne(db, async () => ({ status: 'ready', title: '', html: '', markdown: 'Complete story' })));
    assert.deepEqual(await json(request(path)), { summary: null, tags: [] });
    await checkChat('Complete story');
    const cached = calls.length;
    await json(request(fetchPath, 'POST', { browserOnly: true }), 202);
    assert.deepEqual(await json(request(path)), { summary: null, tags: [] });
    assert.ok(await workOne(db, async () => ({ status: 'ready', title: '', html: '', markdown: 'Complete story' })));
    await json(request(path + '/summary', 'POST'));
    await json(request(path + '/tags', 'POST'));
    assert.equal(calls.length, cached);
    await json(request(fetchPath, 'POST', { browserOnly: true }), 202);
    assert.ok(await workOne(db, async () => ({ status: 'blocked', title: '', html: '', markdown: '' })));
    await checkChat('Feed excerpt');

    const fullOnly = await item('');
    await db.query("UPDATE items SET kind = 'rss', full_content_status = 'ready', full_markdown = 'Only text' WHERE id = $1", [fullOnly]);
    await json(request(configPath, 'PUT', { ...settings, embeddingModel: 'test-embedding', autoSummarize: true, autoTag: true }));
    const before = calls.length;
    while (await workAi(db)) assert.ok(calls.length - before < 50);
    const inputs = calls.slice(before).map(({ body }) => body.input);
    assert.ok(inputs.includes('Notes\n\nOnly text'));
    assert.ok(inputs.includes('Notes\n\nFeed excerpt'));

    await json(request(fetchPath, 'POST', { browserOnly: true }), 202);
    assert.ok(await workOne(db, async () => ({ status: 'ready', title: '', html: '', markdown: 'Revised story' })));
    assert.deepEqual(await json(request(path)), { summary: null, tags: [], pending: true });
    const start = calls.length;
    for (let i = 0; i < 3; i++) assert.ok(await workAi(db));
    const generated = calls.slice(start).map(({ body }) => body.input ?? JSON.parse(body.messages![1].content).article);
    assert.deepEqual(generated.sort(), ['Notes\n\nRevised story', 'Revised story', 'Revised story']);
    const saved = await json(request(path));
    assert.deepEqual(saved, { summary: 'A fixture summary', tags: ['topic', 'reading'] });
    await json(request(fetchPath, 'POST', { browserOnly: true }), 202);
    assert.equal(await workAi(db), false);
    assert.ok(await workOne(db, async () => ({ status: 'ready', title: '', html: '', markdown: 'Revised story' })));
    assert.equal(await workAi(db), false);
    assert.deepEqual(await json(request(path)), saved);
    assert.equal(calls.length, start + 3);
  });

  await t.test('embedding backfill includes an unchanged article while its fetch waits on settings', async () => {
    const user = await member();
    const save = (embeddingModel: string) => json(request(configPath, 'PUT', { ...settings, embeddingModel }, user.cookie));
    await save('old-model');
    const id = await item('Unchanged excerpt', { tenantId: user.tenantId });
    await db.query("UPDATE items SET kind = 'rss' WHERE id = $1", [id]);
    await json(request('/items/' + id + '/full-content', 'POST', {}, user.cookie), 202);
    assert.ok(await workAi(db));
    const blocker = await db.connect();
    async function waitForWaiter(pid: number) {
      for (let attempt = 0; attempt < 100; attempt++) {
        const { rows } = await db.query<{ pid: number }>('SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid]);
        if (rows[0]) return rows[0].pid;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.fail('expected a blocked transaction');
    }
    try {
      await blocker.query('BEGIN');
      const lock = await blocker.query('SELECT pg_backend_pid() AS pid FROM ai_configs WHERE tenant_id = $1 FOR UPDATE', [user.tenantId]);
      const saving = save('replacement-model');
      const writer = await waitForWaiter(lock.rows[0].pid);
      const fetching = workOne(db, async () => ({ status: 'blocked', title: '', html: '', markdown: '' }));
      await waitForWaiter(writer);
      await blocker.query('COMMIT');
      await Promise.all([saving, fetching]);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
    assert.ok(await workAi(db));
    assert.equal(calls.at(-1)?.body.model, 'replacement-model');
    assert.equal(calls.at(-1)?.body.input, 'Notes\n\nUnchanged excerpt');
  });

  await t.test('changing embedding model during a refetch embeds only the final full article', async () => {
    const user = await member();
    const id = await item('Short excerpt', { tenantId: user.tenantId });
    const save = (embeddingModel: string) => json(request(configPath, 'PUT', { ...settings, embeddingModel }, user.cookie));
    await db.query("UPDATE items SET kind = 'rss', full_content_status = 'ready', full_markdown = 'Full story' WHERE id = $1", [id]);
    await save('old-model');
    assert.ok(await workAi(db));
    const before = calls.length;
    await json(request('/items/' + id + '/full-content', 'POST', { browserOnly: true }, user.cookie), 202);
    await save('new-model');
    await workAi(db);
    assert.ok(await workOne(db, async () => ({ status: 'ready', title: '', html: '', markdown: 'Full story' })));
    assert.ok(await workAi(db));
    assert.deepEqual(calls.slice(before).map(({ body }) => [body.model, body.input]), [['new-model', 'Notes\n\nFull story']]);
  });
});
