import type { Pool } from 'pg';
import { bookStorage } from './book-storage.js';
import { transaction } from './db.js';
import type { Item } from './items.js';
import { itemMetadataFields } from './items.js';

type ItemMetadata = Omit<Item, 'html' | 'markdown'>;
type ItemChunk = ItemMetadata & { markdown: string; totalCharacters: number };

export async function readItemChunk(db: Pool, tenantId: string, id: string, offset: number, limit: number) {
  const { rows: [item] } = await db.query<ItemChunk>(
    'SELECT ' + itemMetadataFields + ', ' +
    'substring(markdown FROM $3::integer FOR $4::integer) AS markdown, char_length(markdown) AS "totalCharacters" ' +
    'FROM items WHERE tenant_id = $1 AND id = $2',
    [tenantId, id, offset + 1, limit],
  );
  if (!item) return null;
  const end = offset + limit;
  return { ...item, offset, nextOffset: end < item.totalCharacters ? end : null };
}

export async function listItemTags(db: Pool, tenantId: string, limit: number, offset: number) {
  const { rows } = await db.query<{ tag: string }>(
    'SELECT DISTINCT unnest(tags) AS tag FROM items WHERE tenant_id = $1 ORDER BY tag LIMIT $2 OFFSET $3',
    [tenantId, limit, offset],
  );
  return rows.map(({ tag }) => tag);
}

type Patch = { location?: Item['location']; isRead?: boolean; addTags?: string[]; removeTags?: string[] };

export async function patchItem(db: Pool, tenantId: string, id: string, patch: Patch) {
  return transaction(db, async (client) => {
    const { rows: [previous] } = await client.query<{ tags: string[] }>(
      'SELECT tags FROM items WHERE tenant_id = $1 AND id = $2 FOR NO KEY UPDATE', [tenantId, id],
    );
    if (!previous) return { status: 'missing' } as const;

    const tags = new Set(previous.tags);
    for (const tag of patch.addTags ?? []) tags.add(tag);
    for (const tag of patch.removeTags ?? []) tags.delete(tag);
    if (tags.size > 100) return { status: 'too_many_tags' } as const;

    const { rows: [item] } = await client.query<Pick<Item, 'id' | 'location' | 'isRead' | 'tags' | 'publishedAt'>>(
      'UPDATE items SET location = COALESCE($3, location), is_read = COALESCE($4, is_read), tags = $5 ' +
      'WHERE tenant_id = $1 AND id = $2 RETURNING id, location, is_read AS "isRead", tags, published_at AS "publishedAt"',
      [tenantId, id, patch.location ?? null, patch.isRead ?? null, [...tags]],
    );
    return { status: 'updated', item: item! } as const;
  });
}

export async function deleteItem(db: Pool, tenantId: string, id: string) {
  return transaction(db, async (client) => {
    const { rows: [item] } = await client.query<Pick<Item, 'kind'>>(
      'DELETE FROM items WHERE tenant_id = $1 AND id = $2 RETURNING kind', [tenantId, id],
    );
    if (!item) return false;
    if (item.kind === 'pdf' || item.kind === 'epub') {
      await client.query('INSERT INTO book_cleanup_jobs (tenant_id, item_id) VALUES ($1, $2)', [tenantId, id]);
    }
    return true;
  });
}

export async function cleanDeletedBook(db: Pool) {
  const pending = await db.query('SELECT 1 FROM book_cleanup_jobs WHERE available_at <= now() LIMIT 1');
  if (!pending.rowCount) return false;
  return transaction(db, async (client) => {
    const { rows: [job] } = await client.query<{ tenantId: string; id: string }>(
      'SELECT tenant_id AS "tenantId", item_id AS id FROM book_cleanup_jobs WHERE available_at <= now() ' +
      'ORDER BY available_at LIMIT 1 FOR UPDATE SKIP LOCKED',
    );
    if (!job) return false;
    try {
      await bookStorage.remove({ ...job, variant: 'cover' });
      await bookStorage.remove({ ...job, variant: 'original' });
    } catch {
      await client.query("UPDATE book_cleanup_jobs SET available_at = now() + interval '1 minute' WHERE tenant_id = $1 AND item_id = $2", [job.tenantId, job.id]);
      return true;
    }
    await client.query('DELETE FROM book_cleanup_jobs WHERE tenant_id = $1 AND item_id = $2', [job.tenantId, job.id]);
    return true;
  });
}
