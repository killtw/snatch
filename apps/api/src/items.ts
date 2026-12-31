import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { transaction } from './db.js';
import type { Database } from './db.js';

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
  z.strictObject({ sourceId: z.uuid().toLowerCase() }),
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
const previewLimit = 160;
const listFields = itemMetadataFields + ', created_at AS "createdAt", substr(markdown, 1, ' + (previewLimit + 1) + ') AS preview';
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function trimPreview(item: ItemMetadata & { preview?: string | null }) {
  const text = item.preview;
  if (!text || text.length <= previewLimit) return;
  const extra = Array.from(text)[previewLimit];
  if (!extra) return;
  const boundary = graphemes.segment(text).containing(text.length - extra.length);
  if (boundary) item.preview = text.slice(0, boundary.index);
}

const detailFields = fields + ', full_html AS "fullHtml", full_markdown AS "fullMarkdown", full_content_status AS "fullContentStatus"';
type ItemDetail = Item & { fullHtml: string; fullMarkdown: string; fullContentStatus: Item['status'] | null };

const orderBy: Record<ItemSort, string> = {
  newest: 'COALESCE(published_at, created_at) DESC, id DESC',
  oldest: 'COALESCE(published_at, created_at) ASC, id ASC',
  title: 'lower(title) ASC, id ASC',
};

const sourceItems = (parameter: number, includeArchived = false) =>
  'source_id = $' + parameter + (includeArchived ? '' : " AND location <> 'archive'");

async function findItems<T extends ItemMetadata>(db: Database, tenantId: string, filters: ItemFilters, projection: string, page: ItemPage) {
  const sql = 'SELECT ' + projection + ' FROM items ' +
    "WHERE tenant_id = $1 AND ($2 IS NULL OR CASE WHEN $2 = 'inbox' " +
    "THEN location IN ('inbox', 'feed') AND NOT is_read ELSE location = $2 END) " +
    'AND ($3 IS NULL OR EXISTS (SELECT 1 FROM json_each(items.tags) WHERE value = $3)) ' +
    'AND ($4 IS NULL OR instr(lower(title), lower($4)) > 0 OR instr(lower(url), lower($4)) > 0 OR EXISTS (' +
    'SELECT 1 FROM ebooks WHERE ebooks.tenant_id = items.tenant_id AND ebooks.item_id = items.id ' +
    'AND instr(lower(ebooks.author), lower($4)) > 0)) ' +
    'AND ($5 IS NULL OR (' + sourceItems(5, filters.location === 'archive') + ')) ' +
    'ORDER BY ' + orderBy[filters.sort ?? 'newest'] + ' LIMIT $6 OFFSET $7';
  const { rows } = await db.query<T>(sql, [
    tenantId, filters.location ?? null, filters.tag ?? null, filters.q || null, filters.sourceId ?? null, page.limit, page.offset,
  ]);
  return rows;
}

export async function listItems(db: Database, tenantId: string, filters: ItemFilters, page: ItemPage, summary: boolean) {
  const items = await findItems<ItemMetadata>(db, tenantId, filters, summary ? listFields : fields, page);
  if (summary) items.forEach(trimPreview);
  return items;
}

export function listItemSummaries(db: Database, tenantId: string, filters: ItemFilters, page: ItemPage): Promise<ItemSummary[]> {
  return findItems<ItemSummary>(db, tenantId, filters, itemMetadataFields + ', substr(markdown, 1, 400) AS excerpt', page);
}

export async function getItem(db: Database, tenantId: string, id: string): Promise<Item | ItemDetail | null> {
  const { rows: [item] } = await db.query<ItemDetail>('SELECT ' + detailFields + ' FROM items WHERE tenant_id = $1 AND id = $2', [tenantId, id]);
  if (!item) return null;
  if (item.kind === 'rss') return item;
  const { fullHtml: _html, fullMarkdown: _markdown, fullContentStatus: _status, ...original } = item;
  return original;
}

export async function createItem(db: Database, tenantId: string, url: string): Promise<string> {
  const id = randomUUID();
  await transaction(db, async (client) => {
    await client.query('INSERT INTO items (tenant_id, id, url, title) VALUES ($1, $2, $3, $3)', [tenantId, id, url]);
    await client.query('INSERT INTO ingestion_jobs (tenant_id, item_id, browser_only) VALUES ($1, $2, false)', [tenantId, id]);
  });
  return id;
}

export async function updateItem(db: Database, tenantId: string, id: string, patch: z.infer<typeof itemPatch>, summary: boolean) {
  const { rows: [item] } = await db.query<ItemMetadata>(
    'UPDATE items SET location = COALESCE($3, location), is_read = COALESCE($4, is_read), ' +
    'tags = COALESCE($5, tags), progress = COALESCE($6, progress) WHERE tenant_id = $1 AND id = $2 RETURNING ' + (summary ? listFields : fields),
    [tenantId, id, patch.location ?? null, patch.isRead ?? null, patch.tags ?? null, patch.progress ?? null],
  );
  if (summary && item) trimPreview(item);
  return item ?? null;
}

export async function markAllRead(db: Database, tenantId: string, scope: z.infer<typeof markAllReadScope>): Promise<number> {
  const prefix = 'UPDATE items SET is_read = true WHERE tenant_id = $1 AND NOT is_read AND ';
  const result = 'sourceId' in scope
    ? await db.query(prefix + sourceItems(2), [tenantId, scope.sourceId])
    : await db.query(prefix + "location = 'feed'", [tenantId]);
  return result.rowCount ?? 0;
}

export async function listTags(db: Database, tenantId: string, limit = -1, offset = 0): Promise<string[]> {
  const { rows } = await db.query<{ tag: string }>(
    'SELECT DISTINCT tag.value AS tag FROM items CROSS JOIN json_each(items.tags) AS tag ' +
    'WHERE tenant_id = $1 ORDER BY tag LIMIT $2 OFFSET $3',
    [tenantId, limit, offset],
  );
  return rows.map(({ tag }) => tag);
}

export async function fetchFullContent(db: Database, tenantId: string, id: string, browserOnly: boolean) {
  return transaction(db, async (client) => {
    const { rows: [item] } = await client.query<ItemDetail>(
      'SELECT ' + detailFields + " FROM items WHERE tenant_id = $1 AND id = $2 AND kind = 'rss'",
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

export async function refetchItem(db: Database, tenantId: string, id: string): Promise<Item | null> {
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

export async function pasteItem(db: Database, tenantId: string, id: string, text: string): Promise<Item | null> {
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
