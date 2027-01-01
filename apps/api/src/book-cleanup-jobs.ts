import type { Database } from './db.js';
import type { BookIdentity } from './book-storage.js';

type CleanupLease = BookIdentity & { token: string };

export type BookCleanupQueue = {
  claim(): Promise<CleanupLease | null>;
  finish(lease: CleanupLease, removed: boolean): Promise<boolean>;
};

const now = "strftime('%Y-%m-%dT%H:%M:%f000Z', 'now')";
const due = `available_at <= ${now} AND (lease_until IS NULL OR lease_until <= ${now})`;
const active = `tenant_id = $1 AND item_id = $2 AND lease_token = $3 AND lease_until > ${now}`;

export async function hasDueBookCleanup(db: Database) {
  return (await db.query(`SELECT 1 FROM book_cleanup_jobs WHERE ${due} LIMIT 1`)).rowCount > 0;
}

export function createNodeBookCleanupQueue(db: Database): BookCleanupQueue {
  return {
    claim: async () => {
      if (!await hasDueBookCleanup(db)) return null;
      const { rows: [job] } = await db.query<CleanupLease>(
        "UPDATE book_cleanup_jobs SET lease_token = random_uuid(), lease_until = strftime('%Y-%m-%dT%H:%M:%f000Z', 'now', '+90 seconds') " +
        'WHERE (tenant_id, item_id) = (SELECT tenant_id, item_id FROM book_cleanup_jobs ' +
        `WHERE ${due} ORDER BY available_at, tenant_id, item_id LIMIT 1) ` +
        'RETURNING tenant_id AS "tenantId", item_id AS id, lease_token AS token');
      return job ?? null;
    },
    async finish({ tenantId, id, token }, removed) {
      const { rowCount } = await db.query(removed
        ? `DELETE FROM book_cleanup_jobs WHERE ${active}`
        : 'UPDATE book_cleanup_jobs SET lease_token = NULL, lease_until = NULL, ' +
          "available_at = strftime('%Y-%m-%dT%H:%M:%f000Z', 'now', '+1 minute') " +
          `WHERE ${active}`, [tenantId, id, token]);
      return rowCount > 0;
    },
  };
}
