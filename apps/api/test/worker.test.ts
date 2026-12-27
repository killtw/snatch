import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { Database, migrate } from '../src/db.js';
import { startWorker, workOne } from '../src/worker.js';
import type { Ingest } from '../src/worker.js';

async function database(t: TestContext) {
  const db = new Database(':memory:');
  t.after(() => db.end());
  await migrate(db);
  return db;
}

test('a reclaimed ingestion job ignores the original result', { timeout: 2_000 }, async (t) => {
  const db = await database(t);
  const tenantId = randomUUID();
  const itemId = randomUUID();
  const key = [tenantId, itemId];
  const url = 'https://example.com/article';
  await db.query('INSERT INTO tenants (tenant_id) VALUES ($1)', [tenantId]);
  await db.query("INSERT INTO items (tenant_id, id, url, title) VALUES ($1, $2, $3, 'Pending')", [...key, url]);
  await db.query('INSERT INTO ingestion_jobs (tenant_id, item_id, browser_only) VALUES ($1, $2, true)', key);
  const readItem = async () => (await db.query('SELECT title, status FROM items WHERE tenant_id = $1 AND id = $2', key)).rows[0];

  type Result = Awaited<ReturnType<Ingest>>;
  const original = Promise.withResolvers<Result>();
  const replacement = Promise.withResolvers<Result>();
  const started = Promise.withResolvers<void>();
  const reclaimed = Promise.withResolvers<void>();
  const calls: unknown[] = [];
  const oldWork = workOne(db, (...args) => {
    calls.push(args);
    started.resolve();
    return original.promise;
  });
  let newWork: Promise<boolean> | undefined;
  const article = (title: string): Result => ({ status: 'ready', title, html: '<p>Article</p>', markdown: 'Article' });
  try {
    await started.promise;
    assert.equal(await workOne(db, async () => assert.fail('claimed job is still leased')), false);
    await db.query('UPDATE ingestion_jobs SET lease_until = $3 WHERE tenant_id = $1 AND item_id = $2', [...key, new Date(0)]);

    newWork = workOne(db, (...args) => {
      calls.push(args);
      reclaimed.resolve();
      return replacement.promise;
    });
    await reclaimed.promise;
    original.resolve(article('Stale result'));
    assert.equal(await oldWork, true);
    assert.deepEqual(await readItem(), { title: 'Pending', status: 'pending' });

    replacement.resolve(article('Current result'));
    assert.equal(await newWork, true);
    assert.deepEqual(await readItem(), { title: 'Current result', status: 'ready' });
    assert.deepEqual(calls, [[url, true], [url, true]]);
    assert.equal(await workOne(db, async () => assert.fail('completed job is gone')), false);
  } finally {
    original.resolve(article('Stale result'));
    replacement.resolve(article('Current result'));
    await Promise.all([oldWork, newWork]);
  }
});

test('shutdown cancels pending interactive and maintenance timers', { timeout: 2_000 }, async (t) => {
  const db = await database(t);
  let polls = 0;
  const poll = async () => { polls++; return false; };
  const stop = startWorker(db, async () => assert.fail(), { interactive: [poll], maintenance: [poll] });
  await setImmediate();
  await stop();
  assert.equal(polls, 2);
});
