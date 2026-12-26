import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { queryEmbedding } from './ai-provider.js';
import { transaction } from './db.js';

export const location = z.enum(['inbox', 'later', 'archive', 'feed']);
export const itemSort = z.enum(['newest', 'oldest', 'title']);
export const itemPageLimit = z.number().int().min(1).max(100);
export const maxItemOffset = 1_000_000;
export const itemPageOffset = z.number().int().min(0).max(maxItemOffset);
export const nonNul = (value: string) => !value.includes('\0');
export const tag = z.string().trim().min(1).max(100).refine(nonNul);
export const itemPatch = z.strictObject({
  location: location.optional(),
  isRead: z.boolean().optional(),
  tags: z.array(tag).max(100).transform((tags) => [...new Set(tags)]).optional(),
  progress: z.number().min(0).max(1).optional(),
});
export const markAllReadScope = z.union([
  z.strictObject({ location: z.literal('feed') }),
  z.strictObject({ sourceId: z.uuid() }),
]);

export type Item = {
  kind: 'web' | 'rss' | 'email' | 'pdf' | 'epub';
  sourceId: string | null;
  id: string;
  url: string;
  title: string;
  publishedAt: Date | null;
  location: z.infer<typeof location>;
  isRead: boolean;
  tags: string[];
  progress: number;
  status: 'pending' | 'ready' | 'blocked';
  html: string;
  markdown: string;
};

type ItemSort = z.infer<typeof itemSort>;
type ItemFilters = { location?: Item['location']; tag?: string; q?: string; sourceId?: string; sort?: ItemSort };
type ItemPage = { limit: number; offset: number };
type ItemMetadata = Omit<Item, 'html' | 'markdown'>;
type ItemSummary = ItemMetadata & { excerpt: string };
export const itemMetadataFields = 'id, kind, source_id AS "sourceId", url, title, published_at AS "publishedAt", ' +
  'location, is_read AS "isRead", tags, progress, status';
const fields = itemMetadataFields + ', html, markdown';

const detailFields = fields + ', full_html AS "fullHtml", full_markdown AS "fullMarkdown", full_content_status AS "fullContentStatus"';
type ItemDetail = Item & { fullHtml: string; fullMarkdown: string; fullContentStatus: Item['status'] | null };

const orderBy: Record<ItemSort, string> = {
  newest: 'COALESCE(published_at, created_at) DESC, id DESC',
  oldest: 'COALESCE(published_at, created_at) ASC, id ASC',
  title: 'lower(title) ASC, id ASC',
};

const keywordMatch = "search_document @@ plainto_tsquery('simple'::regconfig, $4) " +
  'OR lower(title) LIKE lower($5) OR lower(markdown) LIKE lower($5) ' +
  'OR (length($4) >= 3 AND (lower($4) OPERATOR(public.<%) lower(title) ' +
  'OR lower($4) OPERATOR(public.<%) lower(markdown)))';

const sourceItems = (parameter: number, includeArchived = false) =>
  'source_id = $' + parameter + (includeArchived ? '' : " AND location <> 'archive'");

async function findItems<T extends ItemMetadata>(db: Pool, tenantId: string, filters: ItemFilters, projection: string, page: ItemPage) {
  const { q, sort } = filters;
  const pattern = q ? '%' + q.replace(/[\\%_]/g, '\\$&') + '%' : null;
  const semantic = q && filters.location !== 'feed' ? await queryEmbedding(db, tenantId, q) : null;
  const filtersSql = "WHERE tenant_id = $1 AND ($2::text IS NULL OR CASE WHEN $2 = 'inbox' " +
    "THEN location IN ('inbox', 'feed') AND NOT is_read ELSE location = $2 END) " +
    'AND ($3::text IS NULL OR tags @> ARRAY[$3]) AND ($6::uuid IS NULL OR (' + sourceItems(6, filters.location === 'archive') + ')) ';
  const values: Array<string | number | null> = [tenantId, filters.location ?? null, filters.tag ?? null, q || null, pattern, filters.sourceId ?? null];
  const ordering = orderBy[sort ?? 'newest'];
  let sql = 'SELECT ' + projection + ' FROM items ' + filtersSql +
    'AND ($4::text IS NULL OR ' + keywordMatch + ') ORDER BY ' + ordering;
  if (semantic) {
    values.push(semantic.revision, semantic.vector);
    sql = 'WITH matched AS (SELECT i.id AS item_id, (' + keywordMatch + ') AS lexical, ' +
      "CASE WHEN i.status = 'ready' AND i.location <> 'feed' AND public.vector_dims(r.embedding) = public.vector_dims($8::public.vector) " +
      'THEN 1 - (r.embedding OPERATOR(public.<=>) $8::public.vector) END AS similarity ' +
      'FROM (SELECT id, search_document, title, markdown, status, location FROM items ' + filtersSql + ') i ' +
      'LEFT JOIN ai_item_results r ON r.tenant_id = $1 AND r.item_id = i.id AND r.embedding_revision = $7 ' +
      'AND EXISTS (SELECT FROM ai_configs c WHERE c.tenant_id = $1 AND c.embedding_revision = $7)) ' +
      'SELECT ' + projection + ' FROM items JOIN matched ON items.id = matched.item_id ' +
      'WHERE tenant_id = $1 AND (lexical OR similarity >= 0.35) ' +
      'ORDER BY ' + (sort ? '' : 'lexical::int + GREATEST(similarity, 0) DESC, ') + ordering;
  }
  sql += ' LIMIT $' + (values.length + 1) + ' OFFSET $' + (values.length + 2);
  values.push(page.limit, page.offset);
  const { rows } = await db.query<T>(sql, values);
  return rows;
}

export function listItems(db: Pool, tenantId: string, filters: ItemFilters, page: ItemPage, summary: boolean) {
  return findItems<ItemMetadata>(db, tenantId, filters, summary ? itemMetadataFields : fields, page);
}

export function listItemSummaries(db: Pool, tenantId: string, filters: ItemFilters, page: ItemPage): Promise<ItemSummary[]> {
  return findItems<ItemSummary>(db, tenantId, filters, itemMetadataFields + ', left(markdown, 400) AS excerpt', page);
}

export async function getItem(db: Pool, tenantId: string, id: string): Promise<Item | ItemDetail | null> {
  const { rows: [item] } = await db.query<ItemDetail>('SELECT ' + detailFields + ' FROM items WHERE tenant_id = $1 AND id = $2', [tenantId, id]);
  if (!item) return null;
  if (item.kind === 'rss') return item;
  const { fullHtml: _html, fullMarkdown: _markdown, fullContentStatus: _status, ...original } = item;
  return original;
}

export async function createItem(db: Pool, tenantId: string, url: string): Promise<string> {
  const id = randomUUID();
  await transaction(db, async (client) => {
    await client.query('INSERT INTO items (tenant_id, id, url, title) VALUES ($1, $2, $3, $3)', [tenantId, id, url]);
    await client.query('INSERT INTO ingestion_jobs (tenant_id, item_id, browser_only) VALUES ($1, $2, false)', [tenantId, id]);
  });
  return id;
}

export async function updateItem(db: Pool, tenantId: string, id: string, patch: z.infer<typeof itemPatch>, summary: boolean) {
  const { rows: [item] } = await db.query<ItemMetadata>(
    'UPDATE items SET location = COALESCE($3, location), is_read = COALESCE($4, is_read), ' +
    'tags = COALESCE($5, tags), progress = COALESCE($6, progress) WHERE tenant_id = $1 AND id = $2 RETURNING ' + (summary ? itemMetadataFields : fields),
    [tenantId, id, patch.location ?? null, patch.isRead ?? null, patch.tags ?? null, patch.progress ?? null],
  );
  return item ?? null;
}

export async function markAllRead(db: Pool, tenantId: string, scope: z.infer<typeof markAllReadScope>): Promise<number> {
  const prefix = 'UPDATE items SET is_read = true WHERE tenant_id = $1 AND NOT is_read AND ';
  const result = 'sourceId' in scope
    ? await db.query(prefix + sourceItems(2), [tenantId, scope.sourceId])
    : await db.query(prefix + "location = 'feed'", [tenantId]);
  return result.rowCount ?? 0;
}

export async function listTags(db: Pool, tenantId: string): Promise<string[]> {
  const { rows } = await db.query<{ tag: string }>(
    'SELECT DISTINCT unnest(tags) AS tag FROM items WHERE tenant_id = $1 ORDER BY tag',
    [tenantId],
  );
  return rows.map(({ tag }) => tag);
}

// Worker completion takes the same item-then-job lock order as manual writes.
export async function fetchFullContent(db: Pool, tenantId: string, id: string, browserOnly: boolean) {
  return transaction(db, async (client) => {
    const { rows: [item] } = await client.query<ItemDetail>(
      'SELECT ' + detailFields + " FROM items WHERE tenant_id = $1 AND id = $2 AND kind = 'rss' FOR NO KEY UPDATE",
      [tenantId, id],
    );
    if (!item || !URL.canParse(item.url)) return null;
    const url = new URL(item.url);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    if (item.fullContentStatus === 'pending' || (!browserOnly && item.fullContentStatus === 'ready')) return item;
    await client.query("UPDATE items SET full_content_status = 'pending' WHERE tenant_id = $1 AND id = $2", [tenantId, id]);
    await client.query('INSERT INTO ingestion_jobs (tenant_id, item_id, browser_only) VALUES ($1, $2, $3)', [tenantId, id, browserOnly]);
    return { ...item, fullContentStatus: 'pending' as const };
  });
}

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
