import { createHash, randomUUID } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { fetchResource, sanitizeContent } from '@snatch/ingest';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Context } from 'hono';
import type { Pool } from 'pg';
import { z } from 'zod';
import type { ApiEnv } from './app.js';
import { transaction } from './db.js';
import { discoverFeed, FeedSubscriptionError, feedTitle } from './feed-discovery.js';
import { escapeXml, feedXmlLimit, httpUrl, opmlXmlLimit, parseFeed, parseOpml } from './feed-xml.js';
import type { FeedEntry, Subscription } from './feed-xml.js';

export type Source = Subscription & { id: string; kind: 'rss' | 'email'; autoInbox: boolean; fetchFullContent: boolean };
const sourceFields = 'id, kind, address, title, auto_inbox AS "autoInbox", fetch_full_content AS "fetchFullContent"';
const title = z.string().trim().min(1).max(512).refine((value) => !value.includes('\0'));
export const subscribeInput = z.strictObject({ url: z.string().max(8192), title: title.optional() });
const sourcePatch = z.strictObject({ autoInbox: z.boolean().optional(), fetchFullContent: z.boolean().optional(), title: title.optional() });
const idSchema = z.uuid();

async function readJson<T>(c: Context, schema: z.ZodType<T>): Promise<T | undefined> {
  if (c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return undefined;
  const parsed = schema.safeParse(await c.req.json().catch(() => undefined));
  return parsed.success ? parsed.data : undefined;
}

async function addSubscriptions(db: Pool, tenantId: string, subscriptions: Subscription[], customTitle = false): Promise<Source[]> {
  const { rows } = await db.query<Source>(
    'WITH added AS (' +
    "INSERT INTO sources (tenant_id, kind, address, title, title_is_custom) SELECT $1, 'rss', address, title, $3 " +
    'FROM jsonb_to_recordset($2::jsonb) AS input(address text, title text) ORDER BY address ' +
    'ON CONFLICT (tenant_id, kind, address) DO NOTHING RETURNING *' +
    '), scheduled AS (' +
    'INSERT INTO rss_polls (tenant_id, source_id) SELECT tenant_id, id FROM added' +
    ') SELECT ' + sourceFields + ' FROM added',
    [tenantId, JSON.stringify(subscriptions), customTitle],
  );
  return rows;
}

export async function listSources(db: Pool, tenantId: string, options?: { kind: Source['kind']; limit: number; offset: number }) {
  const { rows } = await db.query<Source>(
    'SELECT ' + sourceFields + ' FROM sources WHERE tenant_id = $1 AND ($2::text IS NULL OR kind = $2) ' +
    'ORDER BY lower(title), id LIMIT $3 OFFSET $4',
    [tenantId, options?.kind ?? null, options?.limit ?? null, options?.offset ?? 0],
  );
  return rows;
}

export async function subscribeFeed(db: Pool, tenantId: string, url: URL, label?: string) {
  const existing = await db.query("SELECT 1 FROM sources WHERE tenant_id = $1 AND kind = 'rss' AND address = $2", [tenantId, url.href]);
  if (existing.rowCount) return undefined;
  const subscription = label ? { address: url.href, title: label } : await discoverFeed(url);
  const [source] = await addSubscriptions(db, tenantId, [subscription], !!label);
  return source;
}

export { FeedSubscriptionError };

export async function unsubscribeFeed(db: Pool, tenantId: string, id: string) {
  const { rowCount } = await db.query("DELETE FROM sources WHERE tenant_id = $1 AND id = $2 AND kind = 'rss'", [tenantId, id]);
  return rowCount === 1;
}

export function sourceRoutes(db: Pool) {
  const routes = new Hono<ApiEnv>();
  routes.get('/', async (c) => c.json(await listSources(db, c.var.actor.tenantId)));

  routes.patch('/:id', async (c) => {
    const { success, data: id } = idSchema.safeParse(c.req.param('id'));
    if (!success) return c.json({ error: 'Source not found' }, 404);
    const patch = await readJson(c, sourcePatch);
    if (!patch) return c.json({ error: 'Invalid source update' }, 400);
    const { rows: [source] } = await db.query<Source>(
      'UPDATE sources SET auto_inbox = COALESCE($3, auto_inbox), title = COALESCE($4, title), title_is_custom = title_is_custom OR $4 IS NOT NULL, ' +
      'fetch_full_content = COALESCE($5, fetch_full_content) ' +
      "WHERE tenant_id = $1 AND id = $2 AND ($5::boolean IS NULL OR kind = 'rss') RETURNING " + sourceFields,
      [c.var.actor.tenantId, id, patch.autoInbox ?? null, patch.title ?? null, patch.fetchFullContent ?? null],
    );
    return source ? c.json(source) : c.json({ error: 'Source not found' }, 404);
  });

  return routes;
}

export function feedRoutes(db: Pool) {
  const routes = sourceRoutes(db);
  routes.post('/', async (c) => {
    const input = await readJson(c, subscribeInput);
    const url = input ? httpUrl(input.url) : undefined;
    if (!input || !url) return c.json({ error: 'Enter an HTTP or HTTPS feed URL without credentials' }, 400);
    try {
      const source = await subscribeFeed(db, c.var.actor.tenantId, url, input.title);
      return source ? c.json(source, 201) : c.json({ error: 'Feed is already subscribed' }, 409);
    } catch (error) {
      if (error instanceof FeedSubscriptionError) return c.json({ error: error.message }, 422);
      throw error;
    }
  });

  routes.get('/opml', async (c) => {
    const { rows } = await db.query<Subscription>(
      "SELECT address, title FROM sources WHERE tenant_id = $1 AND kind = 'rss' ORDER BY lower(title), id",
      [c.var.actor.tenantId],
    );
    const outlines = rows.map(({ address, title }) => {
      const label = escapeXml(title);
      return '    <outline type="rss" text="' + label + '" title="' + label + '" xmlUrl="' + escapeXml(address) + '"/>';
    });
    c.header('Content-Type', 'text/xml; charset=utf-8');
    c.header('Content-Disposition', 'attachment; filename="snatch.opml"');
    return c.body(['<?xml version="1.0" encoding="UTF-8"?>', '<opml version="2.0">',
      '  <head><title>Snatch subscriptions</title></head>', '  <body>', ...outlines, '  </body>', '</opml>'].join('\n'));
  });

  routes.post('/opml', bodyLimit({ maxSize: opmlXmlLimit, onError: (c) => c.json({ error: 'OPML is too large' }, 413) }), async (c) => {
    const contentType = c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase();
    if (!contentType || !['text/xml', 'application/xml', 'text/x-opml', 'application/x-opml+xml'].includes(contentType)) {
      return c.json({ error: 'Send an OPML XML document' }, 415);
    }
    const body = Buffer.from(await c.req.arrayBuffer());
    if (body.length > opmlXmlLimit) return c.json({ error: 'OPML is too large' }, 413);
    let subscriptions: Subscription[];
    try {
      subscriptions = parseOpml(body);
    } catch {
      return c.json({ error: 'Invalid OPML document' }, 400);
    }
    const added = await addSubscriptions(db, c.var.actor.tenantId, subscriptions);
    return c.json({ imported: added.length });
  });

  routes.delete('/:id', async (c) => {
    const { success, data: id } = idSchema.safeParse(c.req.param('id'));
    if (!success) return c.json({ error: 'Source not found' }, 404);
    return await unsubscribeFeed(db, c.var.actor.tenantId, id) ? c.body(null, 204) : c.json({ error: 'Source not found' }, 404);
  });
  return routes;
}

type Validators = { validatorUrl: string | null; etag: string | null; lastModified: string | null };
type Poll = Validators & { tenantId: string; sourceId: string; address: string; needsTitle: boolean };
type FetchedEntry = { external_id: string; url: string; title: string; html: string; markdown: string; published_at: string | null };
type PollResult = Validators & { entries: FetchedEntry[]; title: string | null };

function validator(value: IncomingHttpHeaders[string]): string | null {
  return typeof value === 'string' && value.length <= 1024 && value.trim() ? value : null;
}

function prepareItem(entry: FeedEntry): FetchedEntry {
  const { identity, url, title, content, base, publishedAt } = entry;
  const { html, markdown } = sanitizeContent(content, base);
  return {
    external_id: createHash('sha256').update(identity).digest('hex'), url, title,
    html: html.replaceAll('\0', ''), markdown: markdown.replaceAll('\0', ''), published_at: publishedAt,
  };
}

async function fetchPoll(poll: Poll): Promise<PollResult> {
  const headers: Record<string, string> = {};
  const { needsTitle } = poll;
  const headersUrl = !needsTitle && poll.validatorUrl ? new URL(poll.validatorUrl) : undefined;
  if (headersUrl && poll.etag) headers['If-None-Match'] = poll.etag;
  if (headersUrl && poll.lastModified) headers['If-Modified-Since'] = poll.lastModified;
  const response = await fetchResource(poll.address, { limit: feedXmlLimit, headers, headersUrl });
  const unchanged = response.status === 304 && headersUrl?.href === response.url.href;
  if (!unchanged && response.status !== 200) throw new Error('Feed returned a non-success status');
  const etag = validator(response.headers.etag) ?? (unchanged ? poll.etag : null);
  const lastModified = validator(response.headers['last-modified']) ?? (unchanged ? poll.lastModified : null);
  const feed = unchanged ? undefined : parseFeed(response.body, response.url);
  return {
    validatorUrl: etag || lastModified ? response.url.href : null, etag, lastModified,
    entries: feed?.entries.map(prepareItem) ?? [],
    title: feed && needsTitle ? await feedTitle(feed, response.url) : null,
  };
}

export async function pollOne(db: Pool): Promise<boolean> {
  const token = randomUUID();
  const { rows: [poll] } = await db.query<Poll>(
    'WITH candidate AS (SELECT tenant_id, source_id FROM rss_polls ' +
    'WHERE available_at <= now() AND (lease_until IS NULL OR lease_until <= now()) ' +
    'ORDER BY available_at, tenant_id, source_id LIMIT 1 FOR UPDATE SKIP LOCKED), ' +
    "claimed AS (UPDATE rss_polls p SET lease_token = $1, lease_until = now() + interval '90 seconds' " +
    'FROM candidate c WHERE p.tenant_id = c.tenant_id AND p.source_id = c.source_id RETURNING p.*) ' +
    'SELECT c.tenant_id AS "tenantId", c.source_id AS "sourceId", s.address, (s.title = s.address AND NOT s.title_is_custom) AS "needsTitle", ' +
    'c.validator_url AS "validatorUrl", c.etag, c.last_modified AS "lastModified" ' +
    "FROM claimed c JOIN sources s ON s.tenant_id = c.tenant_id AND s.id = c.source_id AND s.kind = 'rss'",
    [token],
  );
  if (!poll) return false;

  const claim = [poll.tenantId, poll.sourceId, token];
  const result = await fetchPoll(poll).catch(() => undefined);
  if (!result) {
    await db.query(
      'UPDATE rss_polls SET lease_token = NULL, lease_until = NULL, failures = LEAST(failures + 1, 12), ' +
      "available_at = now() + LEAST(60 * power(2, failures), 21600) * interval '1 second' " +
      'WHERE tenant_id = $1 AND source_id = $2 AND lease_token = $3 AND lease_until > clock_timestamp()',
      claim,
    );
    return true;
  }

  await transaction(db, async (client) => {
    // Unsubscribe locks the source before cascading to the poll row.
    const { rows: [source] } = await client.query<Pick<Source, 'autoInbox' | 'fetchFullContent'>>(
      'SELECT auto_inbox AS "autoInbox", fetch_full_content AS "fetchFullContent" FROM sources WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
      claim.slice(0, 2),
    );
    if (!source) return;
    const { rowCount } = await client.query(
      'UPDATE rss_polls SET lease_token = NULL, lease_until = NULL, failures = 0, ' +
      "available_at = now() + interval '30 minutes', validator_url = $4, etag = $5, last_modified = $6 " +
      'WHERE tenant_id = $1 AND source_id = $2 AND lease_token = $3 AND lease_until > clock_timestamp()',
      [...claim, result.validatorUrl, result.etag, result.lastModified],
    );
    if (!rowCount) return;
    if (result.title) {
      await client.query('UPDATE sources SET title = $3 WHERE tenant_id = $1 AND id = $2 AND title = address AND NOT title_is_custom',
        [poll.tenantId, poll.sourceId, result.title]);
    }
    if (!result.entries.length) return;
    await client.query(
      `WITH input AS (
        SELECT * FROM jsonb_to_recordset($4::jsonb) AS entry(external_id text, url text, title text, html text,
          markdown text, published_at timestamptz)
      ), added AS (
        INSERT INTO items (tenant_id, id, kind, source_id, external_id, url, title, location, status, html, markdown, published_at, full_content_status)
        SELECT $1, gen_random_uuid(), 'rss', $2, external_id, url, title, $3, 'ready', html, markdown, published_at,
          CASE WHEN $5 AND url <> '' THEN 'pending' END FROM input
        ON CONFLICT (tenant_id, source_id, external_id) DO NOTHING
        RETURNING tenant_id, id, full_content_status
      ), queued AS (
        INSERT INTO ingestion_jobs (tenant_id, item_id, browser_only)
        SELECT tenant_id, id, false FROM added WHERE full_content_status = 'pending'
      )
      UPDATE items SET published_at = input.published_at FROM input
      WHERE items.tenant_id = $1 AND items.source_id = $2 AND items.external_id = input.external_id
        AND items.published_at IS NULL AND input.published_at IS NOT NULL`,
      [poll.tenantId, poll.sourceId, source.autoInbox ? 'inbox' : 'feed', JSON.stringify(result.entries), source.fetchFullContent],
    );
  });
  return true;
}
