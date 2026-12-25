import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { Pool } from 'pg';
import { transaction } from '../src/db.js';
import { startWorker } from '../src/worker.js';

test('rollback failure preserves the original error and discards the connection', async () => {
  const original = new Error('job failed');
  let discarded = false;
  const db = { connect: async () => ({
    async query(sql: string) { if (sql === 'ROLLBACK') throw new Error('disconnected'); },
    release(destroy: boolean) { discarded = destroy; },
  }) } as unknown as Pool;
  await assert.rejects(transaction(db, async () => { throw original; }), error => error === original);
  assert.equal(discarded, true);
});

test('shutdown cancels pending interactive and maintenance timers', { timeout: 2000 }, async () => {
  let polls = 0;
  const db = { query: async () => ({ rows: [] }) } as unknown as Pool;
  const poll = async () => { polls++; return false; };
  const stop = startWorker(db, async () => assert.fail(), { interactive: [poll], maintenance: [poll] });
  await setImmediate();
  await stop();
  assert.equal(polls, 2);
});
