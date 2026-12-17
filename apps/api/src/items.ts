import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { transaction } from './db.js';

export const location = z.enum(['inbox', 'later', 'archive', 'feed']);
export const nonNul = (value: string) => !value.includes('\0');
export const tag = z.string().trim().min(1).max(100).refine(nonNul);
export const itemPatch = z.strictObject({
  location: location.optional(),
  isRead: z.boolean().optional(),
  tags: z.array(tag).max(100).transform((tags) => [...new Set(tags)]).optional(),
  progress: z.number().min(0).max(1).optional(),
});

export type Item = {
  kind: 'web' | 'rss' | 'email' | 'pdf' | 'epub';
  sourceId: string | null;
  id: string;
  url: string;
  title: string;
  location: z.infer<typeof location>;
  isRead: boolean;
  tags: string[];
  progress: number;
  status: 'pending' | 'ready' | 'blocked';
  html: string;
  markdown: string;
};

type ItemFilters = { location?: Item['location']; tag?: string; q?: string; sourceId?: string };
const fields = 'id, kind, source_id AS "sourceId", url, title, location, is_read AS "isRead", tags, progress, status, html, markdown';

export async function listItems(db: Pool, tenantId: string, filters: ItemFilters): Promise<Item[]> {
  const { q } = filters;
  const pattern = q ? '%' + q.replace(/[\\%_]/g, '\\$&') + '%' : null;
  const { rows } = await db.query<Item>(
    'SELECT ' + fields + ' FROM items WHERE tenant_id = $1 ' +
    'AND ($2::text IS NULL OR location = $2) AND ($3::text IS NULL OR tags @> ARRAY[$3]) ' +
    "AND ($4::text IS NULL OR search_document @@ plainto_tsquery('simple'::regconfig, $4) " +
    'OR lower(title) LIKE lower($5) OR lower(markdown) LIKE lower($5) ' +
    'OR (length($4) >= 3 AND (lower($4) OPERATOR(public.<%) lower(title) ' +
    'OR lower($4) OPERATOR(public.<%) lower(markdown)))) ' +
    'AND ($6::uuid IS NULL OR source_id = $6) ' +
    'ORDER BY created_at DESC, id DESC',
    [tenantId, filters.location ?? null, filters.tag ?? null, q || null, pattern, filters.sourceId ?? null],
  );
  return rows;
}

export async function getItem(db: Pool, tenantId: string, id: string): Promise<Item | null> {
  const { rows: [item] } = await db.query<Item>('SELECT ' + fields + ' FROM items WHERE tenant_id = $1 AND id = $2', [tenantId, id]);
  return item ?? null;
}

export async function createItem(db: Pool, tenantId: string, url: string): Promise<string> {
  const id = randomUUID();
  await transaction(db, async (client) => {
    await client.query('INSERT INTO items (tenant_id, id, url, title) VALUES ($1, $2, $3, $3)', [tenantId, id, url]);
    await client.query('INSERT INTO ingestion_jobs (tenant_id, item_id, browser_only) VALUES ($1, $2, false)', [tenantId, id]);
  });
  return id;
}

export async function updateItem(db: Pool, tenantId: string, id: string, patch: z.infer<typeof itemPatch>): Promise<Item | null> {
  const { rows: [item] } = await db.query<Item>(
    'UPDATE items SET location = COALESCE($3, location), is_read = COALESCE($4, is_read), ' +
    'tags = COALESCE($5, tags), progress = COALESCE($6, progress) WHERE tenant_id = $1 AND id = $2 RETURNING ' + fields,
    [tenantId, id, patch.location ?? null, patch.isRead ?? null, patch.tags ?? null, patch.progress ?? null],
  );
  return item ?? null;
}

export async function listTags(db: Pool, tenantId: string): Promise<string[]> {
  const { rows } = await db.query<{ tag: string }>(
    'SELECT DISTINCT unnest(tags) AS tag FROM items WHERE tenant_id = $1 ORDER BY tag',
    [tenantId],
  );
  return rows.map(({ tag }) => tag);
}

// Worker completion takes the same item-then-job lock order as manual writes.
export async function refetchItem(db: Pool, tenantId: string, id: string): Promise<Item | null> {
  return transaction(db, async (client) => {
    const { rows: [item] } = await client.query<Item>(
      "UPDATE items SET status = 'pending' WHERE tenant_id = $1 AND id = $2 AND kind = 'web' RETURNING " + fields,
      [tenantId, id],
    );
    if (!item) return null;
    await client.query(
      'INSERT INTO ingestion_jobs (tenant_id, item_id, browser_only) VALUES ($1, $2, true) ' +
      'ON CONFLICT (tenant_id, item_id) DO UPDATE SET browser_only = true, available_at = now(), ' +
      'attempts = 0, lease_token = NULL, lease_until = NULL',
      [tenantId, id],
    );
    return item;
  });
}

const escapeHtml = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export async function pasteItem(db: Pool, tenantId: string, id: string, text: string): Promise<Item | null> {
  const normalized = text.replace(/\r\n?/g, '\n');
  const html = escapeHtml(normalized).split(/\n(?:[ \t]*\n)+/).map((paragraph) => '<p>' + paragraph.replaceAll('\n', '<br>') + '</p>').join('\n');
  const markdown = normalized.replace(/[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/g, '\\$&');
  return transaction(db, async (client) => {
    const { rows: [item] } = await client.query<Item>(
      "UPDATE items SET status = 'ready', html = $3, markdown = $4 WHERE tenant_id = $1 AND id = $2 AND kind = 'web' RETURNING " + fields,
      [tenantId, id, html, markdown],
    );
    if (!item) return null;
    await client.query('DELETE FROM ingestion_jobs WHERE tenant_id = $1 AND item_id = $2', [tenantId, id]);
    return item;
  });
}
