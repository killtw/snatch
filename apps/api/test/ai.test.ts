import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { workAi } from '../src/ai.js';
import { createRustAiQueue } from './support/ai-rust.js';
import { createApp } from '../src/app.js';
import { createSession, createToken } from '../src/auth.js';
import { Database, migrate } from '../src/db.js';
import { workOne } from '../src/worker.js';

const runner = process.env.SNATCH_TEST_RUST_AI_WORKER;

test('BYOK with SQLite and an OpenAI-compatible HTTP provider (' + (runner ? 'Rust' : 'Node') + ')', { timeout: 20_000 }, async (t) => {
  const previousAllowPrivate = process.env.ALLOW_PRIVATE_FETCH;
  const masterKey = randomBytes(32).toString('base64');
  process.env.APP_ENCRYPTION_KEY = masterKey;
  t.after(() => {
    if (previousAllowPrivate === undefined) delete process.env.ALLOW_PRIVATE_FETCH;
    else process.env.ALLOW_PRIVATE_FETCH = previousAllowPrivate;
    delete process.env.APP_ENCRYPTION_KEY;
  });
  const dir = runner ? await mkdtemp(join(tmpdir(), 'snatch-ai-')) : undefined;
  const db = new Database(dir ? join(dir, 'snatch.db') : ':memory:');
  t.after(async () => {
    await db.end();
    if (dir) await rm(dir, { recursive: true, force: true });
  });
  await migrate(db);
  const queue = runner ? createRustAiQueue(db, runner) : undefined;
  const work = () => workAi(db, queue);

  type Call = { url: string; authorization?: string; body: {
    model: string; messages: [{ content: string }, { content: string }];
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
    const instructions = call.body.messages[0].content;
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
  async function item(markdown: string, opts: { id?: string; tenantId?: string; location?: string; pending?: boolean } = {}) {
    const id = opts.id ?? randomUUID();
    await db.query(
      'INSERT INTO items (tenant_id, id, url, title, markdown, location, status) VALUES ($1, $2, $3, $4, $5, $6, $7)',
      [opts.tenantId ?? a.tenantId, id, 'https://notes.example.test', 'Notes', markdown, opts.location ?? 'inbox', opts.pending ? 'pending' : 'ready'],
    );
    return id;
  }
  const key = 'test-fixture-' + randomUUID();
  const settings = { baseUrl, chatModel: 'test-chat', autoSummarize: false, autoTag: false };
  const configPath = '/ai/config';
  const itemPath = (id: string) => '/ai/items/' + id;

  await t.test('config is member-only, tenant scoped and write-only; cross-origin moves require a replacement or clear', async () => {
    await json(request(configPath, 'GET', undefined, ''), 401);
    for (const method of ['GET', 'PUT']) {
      await json(app.request('/api' + configPath, { method, headers: { Authorization: 'Bearer ' + token } }), 403);
    }
    assert.deepEqual(await json(request(configPath)), { baseUrl: '', chatModel: '', autoSummarize: false, autoTag: false, keyConfigured: false });
    process.env.ALLOW_PRIVATE_FETCH = 'false';
    await json(request(configPath, 'PUT', { ...settings, apiKey: key }), 400);
    process.env.ALLOW_PRIVATE_FETCH = 'true';
    await json(request(configPath, 'PUT', { ...settings, baseUrl: baseUrl + '?credential=fixture' }), 400);
    process.env.APP_ENCRYPTION_KEY = '';
    await json(request(configPath, 'PUT', { ...settings, apiKey: key }), 503);
    process.env.APP_ENCRYPTION_KEY = masterKey;
    const saved = { ...settings, keyConfigured: true };
    assert.deepEqual(await json(request(configPath, 'PUT', { ...settings, baseUrl: baseUrl + '/', apiKey: key })), saved);
    const stored = await db.query<{ key_ciphertext: string }>('SELECT key_ciphertext FROM ai_configs WHERE tenant_id = $1', [a.tenantId]);
    assert.ok(stored.rows[0]?.key_ciphertext);
    assert.equal(stored.rows[0].key_ciphertext.includes(key), false);
    await json(request(configPath, 'PUT', { ...settings, baseUrl: baseUrl.replace('127.0.0.1', 'localhost') }), 409);
    assert.deepEqual(await json(request(configPath)), saved);
    const cleared = { baseUrl: null, chatModel: null, autoSummarize: false, autoTag: false };
    const empty = { ...cleared, baseUrl: '', chatModel: '', keyConfigured: false };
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
    assert.equal(await work(), false);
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
    const context = JSON.parse(calls[0]!.body.messages[1].content);
    assert.equal(context.article, 'Selected article ' + 'x'.repeat(15_983));
    const question = 'What is the takeaway?';
    await json(request(path + '/ask', 'POST', { question: ' ' }), 400);
    assert.deepEqual(await json(request(path + '/ask', 'POST', { question })), { answer: 'A fixture answer' });
    assert.equal(JSON.parse(calls.at(-1)!.body.messages[1].content).question, question);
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
    assert.equal(await work(), false);
    assert.equal(calls.length, before);

    const started = Promise.withResolvers<void>();
    const response = Promise.withResolvers<unknown>();
    requests.push(() => { started.resolve(); return response.promise; });
    await json(request('/items/' + feed, 'PATCH', { location: 'inbox' }));
    const task = Promise.all([work(), work()]);
    await Promise.race([started.promise, task.then(() => assert.fail('worker did not send an Inbox request'))]);
    try {
      assert.equal(await work(), false);
      await json(request(itemPath(feed) + '/summary', 'POST'), 409);
      await json(request('/items/' + feed, 'PATCH', { location: 'feed' }));
    } finally {
      response.resolve({ choices: [{ message: { content: 'Stale summary' } }] });
      assert.deepEqual((await task).sort(), [false, true]);
    }
    assert.deepEqual(await json(request(itemPath(feed))), { summary: null, tags: [] });
    assert.equal(await work(), false);
    assert.equal(calls.length, before + 1);

    await json(request('/items/' + pending + '/paste', 'POST', { text: 'Now ready' }));
    assert.equal(await work(), true);
    assert.equal(await work(), false);
    assert.deepEqual(await json(request(itemPath(pending))), { summary: 'A fixture summary', tags: [] });
    await json(request(configPath, 'PUT', { ...settings, autoTag: true }));
    await json(request('/items/' + later, 'PATCH', { location: 'inbox' }));
    assert.equal(await work(), true);
    assert.equal(await work(), false);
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
    assert.equal(JSON.parse(calls.at(-1)!.body.messages[1].content).article, 'Full article');
  });

  await t.test('retryable provider errors delay automatic work and stop after three attempts', async () => {
    await json(request(configPath, 'PUT', { ...settings, autoSummarize: true }));
    const id = await item('Article to retry');
    const path = itemPath(id);
    const before = calls.length;
    for (let attempt = 1; attempt <= 3; attempt++) {
      requests.push(() => 429);
      assert.equal(await work(), true);
      assert.equal(calls.length, before + attempt);
      assert.equal(await work(), false);
      if (attempt < 3) {
        assert.deepEqual(await json(request(path)), { summary: null, tags: [], pending: true });
        await db.query('UPDATE ai_jobs SET available_at = now() WHERE tenant_id = $1 AND item_id = $2', [a.tenantId, id]);
      }
    }
    assert.deepEqual(await json(request(path)), { summary: null, tags: [] });
    await json(request(configPath, 'PUT', settings));
  });

  await t.test('expired leases reject late results before and after a worker takes over', async () => {
    await json(request(configPath, 'PUT', { ...settings, autoSummarize: true }));
    const nodeWork = () => workAi(db);
    const cases = [
      { first: work, next: nodeWork, reclaimFirst: false },
      { first: work, next: nodeWork, reclaimFirst: true },
      ...(runner ? [{ first: nodeWork, next: work, reclaimFirst: true }] : []),
    ];
    for (const { first, next, reclaimFirst } of cases) {
      const id = await item('Article with an expired lease');
      const path = itemPath(id);
      await item('Other tenant has the same item ID', { id, tenantId: b.tenantId });
      const started = Promise.withResolvers<void>();
      const response = Promise.withResolvers<unknown>();
      const before = calls.length;
      requests.push(() => { started.resolve(); return response.promise; });
      const task = first();
      const takeover = Promise.withResolvers<void>();
      const replacement = Promise.withResolvers<unknown>();
      let nextTask: Promise<boolean> | undefined;
      try {
        await Promise.race([started.promise, task.then(() => assert.fail('first worker did not reach provider'))]);
        await db.query("UPDATE ai_jobs SET lease_until = '2000-01-01T00:00:00.000000Z' WHERE tenant_id = $1 AND item_id = $2", [a.tenantId, id]);
        if (reclaimFirst) {
          requests.push(() => { takeover.resolve(); return replacement.promise; });
          nextTask = next();
          await Promise.race([takeover.promise, nextTask.then(() => assert.fail('second worker did not reach provider'))]);
        }
        response.resolve({ choices: [{ message: { content: 'Late summary' } }] });
        assert.equal(await task, true);
        assert.deepEqual(await json(request(path)), { summary: null, tags: [], pending: true });
        replacement.resolve({ choices: [{ message: { content: 'A fixture summary' } }] });
        assert.equal(await (nextTask ?? next()), true);
      } finally {
        response.resolve(null);
        replacement.resolve(null);
        await Promise.all([task, nextTask]);
      }
      assert.deepEqual(await json(request(path)), { summary: 'A fixture summary', tags: [] });
      assert.deepEqual(await json(request(path, 'GET', undefined, b.cookie)), { summary: null, tags: [] });
      assert.equal(await work(), false);
      assert.equal(calls.length, before + 2);
    }
    await json(request(configPath, 'PUT', settings));
  });

  await t.test('changing provider settings during background work resets the retry budget', async () => {
    await json(request(configPath, 'PUT', { ...settings, autoSummarize: true }));
    const id = await item('Article with changing provider settings');
    const path = itemPath(id);
    const started = Promise.withResolvers<void>();
    const response = Promise.withResolvers<unknown>();
    requests.push(() => { started.resolve(); return response.promise; });
    const task = work();
    await Promise.race([started.promise, task.then(() => assert.fail('worker did not reach provider'))]);
    try {
      await json(request(configPath, 'PUT', { ...settings, autoSummarize: true, chatModel: 'replacement-model' }));
    } finally {
      response.resolve({ choices: [{ message: { content: 'Superseded summary' } }] });
      assert.equal(await task, true);
    }
    assert.deepEqual(await json(request(path)), { summary: null, tags: [], pending: true });
    for (let attempt = 0; attempt < 2; attempt++) {
      requests.push(() => 429);
      assert.equal(await work(), true);
      assert.equal(calls.at(-1)?.body.model, 'replacement-model');
      assert.equal(await work(), false);
      await db.query('UPDATE ai_jobs SET available_at = now() WHERE tenant_id = $1 AND item_id = $2', [a.tenantId, id]);
    }
    assert.equal(await work(), true);
    assert.deepEqual(await json(request(path)), { summary: 'A fixture summary', tags: [] });
    await json(request(configPath, 'PUT', settings));
  });

  await t.test('RSS AI follows the available text through fetch and refetch', async () => {
    const id = await item('Feed excerpt');
    await db.query("UPDATE items SET kind = 'rss' WHERE id = $1", [id]);
    const path = itemPath(id);
    const fetchPath = '/items/' + id + '/full-content';
    async function checkChat(expected: string) {
      const before = calls.length;
      await json(request(path + '/summary', 'POST'));
      await json(request(path + '/tags', 'POST'));
      await json(request(path + '/ask', 'POST', { question: 'What happened?' }));
      assert.deepEqual(calls.slice(before).map(({ body }) => JSON.parse(body.messages[1].content).article),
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

    await json(request(configPath, 'PUT', { ...settings, autoSummarize: true, autoTag: true }));
    await json(request(fetchPath, 'POST', { browserOnly: true }), 202);
    assert.ok(await workOne(db, async () => ({ status: 'ready', title: '', html: '', markdown: 'Revised story' })));
    assert.deepEqual(await json(request(path)), { summary: null, tags: [], pending: true });
    const start = calls.length;
    assert.ok(await work());
    assert.ok(await work());
    assert.equal(await work(), false);
    const generated = calls.slice(start).map(({ body }) => JSON.parse(body.messages[1].content).article);
    assert.deepEqual(generated, ['Revised story', 'Revised story']);
    const saved = await json(request(path));
    assert.deepEqual(saved, { summary: 'A fixture summary', tags: ['topic', 'reading'] });
    await json(request(fetchPath, 'POST', { browserOnly: true }), 202);
    assert.equal(await work(), false);
    assert.ok(await workOne(db, async () => ({ status: 'ready', title: '', html: '', markdown: 'Revised story' })));
    assert.equal(await work(), false);
    assert.deepEqual(await json(request(path)), saved);
    assert.equal(calls.length, start + 2);
  });
});

test('idle AI polling does not launch the Rust executable', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'snatch-ai-idle-'));
  const db = new Database(join(dir, 'snatch.db'));
  t.after(async () => {
    await db.end();
    await rm(dir, { recursive: true, force: true });
  });
  await migrate(db);
  const executable = join(dir, 'fail-if-launched');
  await writeFile(executable, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  assert.equal(await workAi(db, createRustAiQueue(db, executable)), false);
});
