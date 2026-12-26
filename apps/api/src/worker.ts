import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Pool } from 'pg';
import { transaction } from './db.js';

type FetchResult = { status: 'ready' | 'blocked'; title: string; html: string; markdown: string };
export type Ingest = (url: string, browserOnly: boolean) => Promise<FetchResult>;
type Job = { tenantId: string; itemId: string; kind: string; url: string; browserOnly: boolean; attempts: number };
const maxAttempts = 3;
const defaultLeaseMs = 90_000;

export async function workOne(db: Pool, ingest: Ingest, leaseMs = defaultLeaseMs): Promise<boolean> {
  const token = randomUUID();
  const { rows: [job] } = await db.query<Job>(
    'WITH candidate AS (SELECT tenant_id, item_id FROM ingestion_jobs ' +
    'WHERE available_at <= now() AND (lease_until IS NULL OR lease_until <= now()) ' +
    'ORDER BY available_at, tenant_id, item_id LIMIT 1 FOR UPDATE SKIP LOCKED), ' +
    'claimed AS (UPDATE ingestion_jobs j SET lease_token = $1, ' +
    "lease_until = now() + $2 * interval '1 millisecond', attempts = j.attempts + 1 " +
    'FROM candidate c WHERE j.tenant_id = c.tenant_id AND j.item_id = c.item_id ' +
    'RETURNING j.tenant_id, j.item_id, j.browser_only, j.attempts) ' +
    'SELECT c.tenant_id AS "tenantId", c.item_id AS "itemId", i.kind, i.url, c.browser_only AS "browserOnly", c.attempts ' +
    'FROM claimed c JOIN items i ON i.tenant_id = c.tenant_id AND i.id = c.item_id',
    [token, leaseMs],
  );
  if (!job) return false;

  const result = job.attempts <= maxAttempts
    ? await ingest(job.url, job.browserOnly).catch(() => undefined)
    : undefined;

  const claim = [job.tenantId, job.itemId, token];
  if (!result && job.attempts < maxAttempts) {
    await db.query(
      'UPDATE ingestion_jobs SET lease_token = NULL, lease_until = NULL, ' +
      "available_at = now() + $4 * interval '1 second' WHERE tenant_id = $1 AND item_id = $2 AND lease_token = $3",
      [...claim, 2 ** job.attempts],
    );
    return true;
  }

  await transaction(db, async (client) => {
    await client.query('SELECT id FROM items WHERE tenant_id = $1 AND id = $2 FOR NO KEY UPDATE', claim.slice(0, 2));
    const { rowCount } = await client.query(
      'DELETE FROM ingestion_jobs WHERE tenant_id = $1 AND item_id = $2 AND lease_token = $3',
      claim,
    );
    if (!rowCount) return;
    const article = result?.status === 'ready' ? result : undefined;
    if (job.kind === 'rss') {
      await client.query(
        'UPDATE items SET full_content_status = $3, full_html = COALESCE($4, full_html), ' +
        'full_markdown = COALESCE($5, full_markdown) WHERE tenant_id = $1 AND id = $2',
        [job.tenantId, job.itemId, article ? 'ready' : 'blocked', article?.html ?? null, article?.markdown ?? null],
      );
      return;
    }
    await client.query(
      'UPDATE items SET status = $3, title = COALESCE($4, title), ' +
      'html = COALESCE($5, html), markdown = COALESCE($6, markdown) WHERE tenant_id = $1 AND id = $2',
      [job.tenantId, job.itemId, article ? 'ready' : 'blocked', result?.title || null,
        article?.html ?? null, article?.markdown ?? null],
    );
  });
  return true;
}

type Queue = () => Promise<boolean>;

async function runQueue(signal: AbortSignal, nextJob: Queue, initialMs: number, maxMs: number) {
  let idleMs = initialMs;
  while (!signal.aborted) {
    try {
      if (await nextJob()) {
        idleMs = initialMs;
        continue;
      }
    } catch {
      console.error('Worker could not process a PostgreSQL job');
    }
    await delay(idleMs, undefined, { signal }).catch(() => undefined);
    idleMs = Math.min(maxMs, idleMs * 2);
  }
}

export function startWorker(db: Pool, ingest: Ingest, queues: { interactive: Queue[]; maintenance: Queue[] }) {
  const stop = new AbortController();
  const interactive = [() => workOne(db, ingest), ...queues.interactive];
  const finished = Promise.all([
    ...interactive.map(job => runQueue(stop.signal, job, 500, 10_000)),
    ...queues.maintenance.map(job => runQueue(stop.signal, job, 1_000, 30_000)),
  ]);
  return async () => {
    stop.abort();
    await finished;
  };
}
