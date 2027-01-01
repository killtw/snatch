import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { transaction } from './db.js';
import type { Database } from './db.js';
import { createRssQueue } from './feeds.js';
import type { ClaimRssPoll } from './feeds.js';

export type FetchResult = { status: 'ready' | 'blocked'; title: string; html: string; markdown: string };
export type ClaimIngestion = (leaseMs: number) => Promise<{
  url: string;
  browserOnly: boolean;
  shouldFetch: boolean;
  finish: (result: FetchResult | undefined) => Promise<void>;
} | undefined>;

export type Ingest = (url: string, browserOnly: boolean) => Promise<FetchResult>;
type Job = { tenantId: string; itemId: string; kind: string; url: string; browserOnly: boolean; attempts: number };
const maxAttempts = 3;
const defaultLeaseMs = 90_000;

async function claimInNode(db: Database, leaseMs: number) {
  const token = randomUUID();
  const job = await transaction(db, async (client) => {
    const { rows: [candidate] } = await client.query<Job>(
      'SELECT j.tenant_id AS "tenantId", j.item_id AS "itemId", i.kind, i.url, j.browser_only AS "browserOnly", j.attempts + 1 AS attempts ' +
      'FROM ingestion_jobs j JOIN items i ON i.tenant_id = j.tenant_id AND i.id = j.item_id ' +
      'WHERE j.available_at <= now() AND (j.lease_until IS NULL OR j.lease_until <= now()) ' +
      'ORDER BY j.available_at, j.tenant_id, j.item_id LIMIT 1',
    );
    if (!candidate) return;
    await client.query(
      "UPDATE ingestion_jobs SET lease_token = $3, lease_until = strftime('%Y-%m-%dT%H:%M:%f000Z', 'now', $4), attempts = $5 " +
      'WHERE tenant_id = $1 AND item_id = $2',
      [candidate.tenantId, candidate.itemId, token, leaseMs / 1_000 + ' seconds', candidate.attempts],
    );
    return candidate;
  });
  if (!job) return;
  return {
    url: job.url,
    browserOnly: job.browserOnly,
    shouldFetch: job.attempts <= maxAttempts,
    finish: (result: FetchResult | undefined) => finishInNode(db, job, token, result),
  };
}

async function finishInNode(db: Database, job: Job, token: string, result: FetchResult | undefined) {
  const claim = [job.tenantId, job.itemId, token];
  if (!result && job.attempts < maxAttempts) {
    await db.query(
      'UPDATE ingestion_jobs SET lease_token = NULL, lease_until = NULL, ' +
      "available_at = strftime('%Y-%m-%dT%H:%M:%f000Z', 'now', $4) WHERE tenant_id = $1 AND item_id = $2 AND lease_token = $3",
      [...claim, 2 ** job.attempts + ' seconds'],
    );
    return;
  }

  await transaction(db, async (client) => {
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
}

export async function workOne(db: Database, ingest: Ingest, leaseMs = defaultLeaseMs, claimIngestion?: ClaimIngestion): Promise<boolean> {
  const job = await (claimIngestion ? claimIngestion(leaseMs) : claimInNode(db, leaseMs));
  if (!job) return false;
  const result = job.shouldFetch ? await ingest(job.url, job.browserOnly).catch(() => undefined) : undefined;
  await job.finish(result);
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
      console.error('Worker could not process a SQLite job');
    }
    await delay(idleMs, undefined, { signal }).catch(() => undefined);
    idleMs = Math.min(maxMs, idleMs * 2);
  }
}

export function startWorker(db: Database, ingest: Ingest, queues: {
  interactive: Queue[]; maintenance: Queue[]; rss?: number; claimIngestion?: ClaimIngestion; claimRss?: ClaimRssPoll;
}) {
  const stop = new AbortController();
  const interactive = [() => workOne(db, ingest, undefined, queues.claimIngestion), ...queues.interactive];
  const rss = queues.rss === undefined ? undefined : createRssQueue(db, queues.rss, stop.signal, queues.claimRss);
  const finished = Promise.all([
    ...interactive.map(job => runQueue(stop.signal, job, 500, 10_000)),
    ...queues.maintenance.map(job => runQueue(stop.signal, job, 1_000, 30_000)),
    rss && runQueue(stop.signal, rss.next, 1_000, 30_000).finally(rss.drain),
  ]);
  return async () => {
    stop.abort();
    await finished;
  };
}
