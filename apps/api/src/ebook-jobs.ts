import { randomUUID } from 'node:crypto';
import type { BookFormat, Cover } from './book-format.js';
import { transaction, type Database } from './db.js';

type EbookLease = { tenantId: string; itemId: string; token: string };
type Ebook = Pick<EbookLease, 'tenantId' | 'itemId'> & BookFormat & { byteLength: number };
type EbookClaim = Ebook & { token: string; shouldExtract: boolean };
export type EbookResult = { title: string | null; author: string | null; text: string; coverType: Cover['type'] | null };
export type EbookQueue = {
  claim(): Promise<EbookClaim | null>;
  finish(lease: EbookLease, result: EbookResult | null): Promise<boolean>;
};

const maxAttempts = 3;
const now = "strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')";
const due = `available_at <= ${now} AND (lease_until IS NULL OR lease_until <= ${now})`;
const active = `tenant_id = $1 AND item_id = $2 AND lease_token = $3 AND lease_until > ${now}`;

export async function hasDueEbookJob(db: Database) {
  return (await db.query(`SELECT 1 FROM ebook_jobs WHERE ${due} LIMIT 1`)).rowCount > 0;
}

export function createNodeEbookQueue(db: Database): EbookQueue {
  return {
    claim: () => transaction(db, async (client) => {
      const { rows: [job] } = await client.query<Ebook & { attempts: number }>(
        'SELECT j.tenant_id AS "tenantId", j.item_id AS "itemId", j.attempts + 1 AS attempts, ' +
        'i.kind, b.page_count AS "pageCount", b.byte_length AS "byteLength" FROM ebook_jobs j ' +
        'JOIN ebooks b ON b.tenant_id = j.tenant_id AND b.item_id = j.item_id ' +
        'JOIN items i ON i.tenant_id = j.tenant_id AND i.id = j.item_id ' +
        `WHERE ${due} ORDER BY j.available_at, j.tenant_id, j.item_id LIMIT 1`);
      if (!job) return null;
      const { attempts, ...book } = job;
      const token = randomUUID();
      await client.query(
        "UPDATE ebook_jobs SET lease_token = $3, lease_until = strftime('%Y-%m-%dT%H:%M:%f000Z', 'now', '+90 seconds'), " +
        'attempts = $4 WHERE tenant_id = $1 AND item_id = $2', [book.tenantId, book.itemId, token, attempts]);
      return { ...book, token, shouldExtract: attempts <= maxAttempts };
    }),
    finish: ({ tenantId, itemId, token }, result) => transaction(db, async (client) => {
      const key = [tenantId, itemId, token];
      if (!result) {
        const { rowCount } = await client.query(
          "UPDATE ebook_jobs SET lease_token = NULL, lease_until = NULL, " +
          "available_at = strftime('%Y-%m-%dT%H:%M:%f000Z', 'now', (1 << attempts) || ' seconds') " +
          `WHERE ${active} AND attempts < $4`, [...key, maxAttempts]);
        if (rowCount) return true;
      }
      const { rowCount } = await client.query(`DELETE FROM ebook_jobs WHERE ${active}`, key);
      if (!rowCount) return false;
      await client.query('UPDATE ebooks SET author = $3, cover_type = $4, cover_key = $5 WHERE tenant_id = $1 AND item_id = $2',
        [tenantId, itemId, result?.author ?? null, result?.coverType ?? null, result?.coverType ? token : null]);
      await client.query('UPDATE items SET status = $3, title = COALESCE($4, title), markdown = COALESCE($5, markdown) ' +
        'WHERE tenant_id = $1 AND id = $2', [tenantId, itemId, result ? 'ready' : 'blocked', result?.title ?? null, result?.text ?? null]);
      return true;
    }),
  };
}
