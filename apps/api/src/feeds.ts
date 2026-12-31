import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import type { IncomingHttpHeaders } from 'node:http';
import { setImmediate } from 'node:timers/promises';
import { fetchResource, sanitizeContent } from '@snatch/ingest';
import type { ReadHop } from '@snatch/ingest';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Context } from 'hono';
import { z } from 'zod';
import type { ApiEnv } from './app.js';
import { transaction } from './db.js';
import type { Database } from './db.js';
import { discoverFeed, FeedSubscriptionError, feedTitle } from './feed-discovery.js';
import { escapeXml, feedXmlLimit, httpUrl, opmlXmlLimit, parseFeed, parseOpml } from './feed-xml.js';
import type { FeedEntry, Subscription } from './feed-xml.js';

export type Source = Subscription & { id: string; kind: 'rss' | 'email'; autoInbox: boolean; fetchFullContent: boolean };
const sourceFields = 'id, kind, address, title, auto_inbox AS "autoInbox", fetch_full_content AS "fetchFullContent"';
const title = z.string().trim().min(1).max(512).refine((value) => !value.includes('\0'));
export const subscribeInput = z.strictObject({ url: z.string().max(8192), title: title.optional() });
const sourcePatch = z.strictObject({ autoInbox: z.boolean().optional(), fetchFullContent: z.boolean().optional(), title: title.optional() });
const idSchema = z.uuid().toLowerCase();

async function readJson<T>(c: Context, schema: z.ZodType<T>): Promise<T | undefined> {
  if (c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return undefined;
  const parsed = schema.safeParse(await c.req.json().catch(() => undefined));
  return parsed.success ? parsed.data : undefined;
}

async function addSubscriptions(db: Database, tenantId: string, subscriptions: Subscription[], customTitle = false): Promise<Source[]> {
  return transaction(db, async (client) => {
    const { rows } = await client.query<Source>(
      'INSERT INTO sources (tenant_id, kind, address, title, title_is_custom) ' +
      "SELECT $1, 'rss', value ->> 'address', value ->> 'title', $3 FROM json_each($2) WHERE true " +
      'ON CONFLICT (tenant_id, kind, address) DO NOTHING RETURNING ' + sourceFields,
      [tenantId, subscriptions, customTitle],
    );
    if (rows.length) {
      await client.query('INSERT INTO rss_polls (tenant_id, source_id) SELECT $1, value FROM json_each($2)',
        [tenantId, rows.map(({ id }) => id)]);
    }
    return rows;
  });
}

export async function listSources(db: Database, tenantId: string, options?: { kind: Source['kind']; limit: number; offset: number }) {
  const { rows } = await db.query<Source>(
    'SELECT ' + sourceFields + ' FROM sources WHERE tenant_id = $1 AND ($2 IS NULL OR kind = $2) ' +
    'ORDER BY lower(title), id LIMIT $3 OFFSET $4',
    [tenantId, options?.kind ?? null, options?.limit ?? -1, options?.offset ?? 0],
  );
  return rows;
}

export async function subscribeFeed(db: Database, tenantId: string, url: URL, label?: string) {
  const existing = await db.query("SELECT 1 FROM sources WHERE tenant_id = $1 AND kind = 'rss' AND address = $2", [tenantId, url.href]);
  if (existing.rowCount) return undefined;
  const subscription = label ? { address: url.href, title: label } : await discoverFeed(url);
  const [source] = await addSubscriptions(db, tenantId, [subscription], !!label);
  return source;
}

export { FeedSubscriptionError };

export async function unsubscribeFeed(db: Database, tenantId: string, id: string) {
  const { rowCount } = await db.query("DELETE FROM sources WHERE tenant_id = $1 AND id = $2 AND kind = 'rss'", [tenantId, id]);
  return rowCount === 1;
}

export function sourceRoutes(db: Database) {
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
      "WHERE tenant_id = $1 AND id = $2 AND ($5 IS NULL OR kind = 'rss') RETURNING " + sourceFields,
      [c.var.actor.tenantId, id, patch.autoInbox ?? null, patch.title ?? null, patch.fetchFullContent ?? null],
    );
    return source ? c.json(source) : c.json({ error: 'Source not found' }, 404);
  });

  return routes;
}

export function feedRoutes(db: Database) {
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
export type PollKey = { tenantId: string; sourceId: string };
export type Poll = Validators & PollKey & { address: string; needsTitle: 0 | 1 };
type FetchedEntry = { external_id: string; url: string; title: string; html: string; markdown: string; published_at: string | null };
export type PollResult = Validators & { entries: FetchedEntry[]; title: string | null };
type ClaimedPoll = Poll & { finish: (result: PollResult | undefined) => Promise<void> };
export type ClaimRssPoll = (key: PollKey) => Promise<ClaimedPoll | undefined>;

function validator(value: IncomingHttpHeaders[string]): string | null {
  return typeof value === 'string' && value.length <= 1024 && value.trim() ? value : null;
}

function prepareItem(entry: FeedEntry): FetchedEntry {
  const { identity, url, title, content, base, publishedAt } = entry;
  const { html, markdown } = sanitizeContent(content, base);
  return {
    external_id: createHash('sha256').update(identity).digest('hex'), url, title,
    html: html.replaceAll('\0', ''), markdown: markdown.replaceAll('\0', ''), published_at: publishedAt?.replace('Z', '000Z') ?? null,
  };
}

async function fetchPoll(poll: Poll, readHop?: ReadHop): Promise<PollResult> {
  const headers: Record<string, string> = {};
  const { needsTitle } = poll;
  const headersUrl = !needsTitle && poll.validatorUrl ? new URL(poll.validatorUrl) : undefined;
  if (headersUrl && poll.etag) headers['If-None-Match'] = poll.etag;
  if (headersUrl && poll.lastModified) headers['If-Modified-Since'] = poll.lastModified;
  const response = await fetchResource(poll.address, { limit: feedXmlLimit, headers, headersUrl, readHop });
  const unchanged = response.status === 304 && headersUrl?.href === response.url.href;
  if (!unchanged && response.status !== 200) throw new Error('Feed returned a non-success status');
  const etag = validator(response.headers.etag) ?? (unchanged ? poll.etag : null);
  const lastModified = validator(response.headers['last-modified']) ?? (unchanged ? poll.lastModified : null);
  const feed = unchanged ? undefined : parseFeed(response.body, response.url);
  return {
    validatorUrl: etag || lastModified ? response.url.href : null, etag, lastModified,
    entries: feed?.entries.map(prepareItem) ?? [],
    title: feed && needsTitle ? await feedTitle(feed, response.url, '', readHop) : null,
  };
}

const rssSourceJoin = "FROM rss_polls p JOIN sources s ON s.tenant_id = p.tenant_id AND s.id = p.source_id AND s.kind = 'rss' ";
const duePoll = 'p.available_at <= now() AND (p.lease_until IS NULL OR p.lease_until <= now())';

function pollHost(address: string | URL) {
  const url = typeof address === 'string' ? URL.parse(address) : address;
  return url?.hostname.replace(/\.$/, '') ?? '';
}

async function findAndClaimPoll(db: Database, claim: ClaimRssPoll, available?: (address: string) => boolean, signal?: AbortSignal) {
  type Candidate = PollKey & { address: string; scheduled: string };
  const pageSize = available ? 64 : 1;
  let cursor: readonly string[] = [];
  while (!signal?.aborted) {
    const { rows } = await db.query<Candidate>(
      "SELECT p.tenant_id AS \"tenantId\", p.source_id AS \"sourceId\", s.address, p.available_at || '' AS scheduled " +
      rssSourceJoin + 'WHERE ' + duePoll +
      (cursor.length ? ' AND (p.available_at, p.tenant_id, p.source_id) > ($1, $2, $3)' : '') +
      ' ORDER BY p.available_at, p.tenant_id, p.source_id LIMIT ' + pageSize,
      cursor,
    );
    for (const { tenantId, sourceId, address } of rows) {
      if (signal?.aborted) return;
      if (available && !available(address)) continue;
      const poll = await claim({ tenantId, sourceId });
      if (poll) return poll;
    }
    if (rows.length < pageSize) return;
    const last = rows.at(-1)!;
    cursor = [last.scheduled, last.tenantId, last.sourceId];
    await setImmediate();
  }
}

async function claimPollInNode(db: Database, key: PollKey): Promise<ClaimedPoll | undefined> {
  const { tenantId, sourceId } = key;
  const token = randomUUID();
  const poll = await transaction(db, async (client) => {
    const { rows: [candidate] } = await client.query<Poll>(
      'SELECT p.tenant_id AS "tenantId", p.source_id AS "sourceId", s.address, ' +
      '(s.title = s.address AND NOT s.title_is_custom) AS "needsTitle", ' +
      'p.validator_url AS "validatorUrl", p.etag, p.last_modified AS "lastModified" ' + rssSourceJoin +
      'WHERE p.tenant_id = $1 AND p.source_id = $2 AND ' + duePoll,
      [tenantId, sourceId],
    );
    if (!candidate) return;
    await client.query(
      "UPDATE rss_polls SET lease_token = $3, lease_until = strftime('%Y-%m-%dT%H:%M:%f000Z', 'now', '+90 seconds') " +
      'WHERE tenant_id = $1 AND source_id = $2',
      [candidate.tenantId, candidate.sourceId, token],
    );
    return candidate;
  });
  if (poll) return { ...poll, finish: result => finishPollInNode(db, key, token, result) };
}

async function finishPoll(poll: ClaimedPoll, readHop?: ReadHop) {
  await poll.finish(await fetchPoll(poll, readHop).catch(() => undefined));
}

async function finishPollInNode(db: Database, poll: PollKey, token: string, result: PollResult | undefined) {
  const claim = [poll.tenantId, poll.sourceId, token];
  if (!result) {
    await db.query(
      'UPDATE rss_polls SET lease_token = NULL, lease_until = NULL, failures = min(failures + 1, 12), ' +
      "available_at = strftime('%Y-%m-%dT%H:%M:%f000Z', 'now', min(60 * (1 << failures), 21600) || ' seconds') " +
      'WHERE tenant_id = $1 AND source_id = $2 AND lease_token = $3 AND lease_until > now()',
      claim,
    );
    return;
  }

  await transaction(db, async (client) => {
    const { rowCount } = await client.query(
      'UPDATE rss_polls SET lease_token = NULL, lease_until = NULL, failures = 0, ' +
      "available_at = strftime('%Y-%m-%dT%H:%M:%f000Z', 'now', '+30 minutes'), validator_url = $4, etag = $5, last_modified = $6 " +
      'WHERE tenant_id = $1 AND source_id = $2 AND lease_token = $3 AND lease_until > now()',
      [...claim, result.validatorUrl, result.etag, result.lastModified],
    );
    if (!rowCount) return;
    if (result.title) {
      await client.query('UPDATE sources SET title = $3 WHERE tenant_id = $1 AND id = $2 AND title = address AND NOT title_is_custom',
        [poll.tenantId, poll.sourceId, result.title]);
    }
    if (!result.entries.length) return;
    const { rows: [source] } = await client.query<Pick<Source, 'autoInbox' | 'fetchFullContent'>>(
      'SELECT auto_inbox AS "autoInbox", fetch_full_content AS "fetchFullContent" FROM sources WHERE tenant_id = $1 AND id = $2',
      [poll.tenantId, poll.sourceId],
    );
    if (!source) return;
    const { rows: added } = await client.query<{ id: string; full_content_status: string | null }>(
      `INSERT INTO items (tenant_id, id, kind, source_id, external_id, url, title, location, status, html, markdown, published_at, full_content_status)
        SELECT $1, random_uuid(), 'rss', $2, value ->> 'external_id', value ->> 'url', value ->> 'title', $3, 'ready',
          value ->> 'html', value ->> 'markdown', value ->> 'published_at',
          CASE WHEN $5 AND value ->> 'url' <> '' THEN 'pending' END FROM json_each($4) WHERE true
        ON CONFLICT (tenant_id, source_id, external_id) DO NOTHING
        RETURNING id, full_content_status`,
      [poll.tenantId, poll.sourceId, source.autoInbox ? 'inbox' : 'feed', result.entries, source.fetchFullContent],
    );
    const queued = added.filter(({ full_content_status }) => full_content_status === 'pending').map(({ id }) => id);
    if (queued.length) {
      await client.query('INSERT INTO ingestion_jobs (tenant_id, item_id, browser_only) SELECT $1, value, false FROM json_each($2)',
        [poll.tenantId, queued]);
    }
    await client.query(
      `UPDATE items SET published_at = input.value ->> 'published_at' FROM json_each($3) AS input
      WHERE items.tenant_id = $1 AND items.source_id = $2 AND items.external_id = input.value ->> 'external_id'
        AND items.published_at IS NULL AND input.value ->> 'published_at' IS NOT NULL`,
      [poll.tenantId, poll.sourceId, result.entries],
    );
  });
}

export async function pollOne(db: Database, claim: ClaimRssPoll = key => claimPollInNode(db, key), signal?: AbortSignal): Promise<boolean> {
  const poll = await findAndClaimPoll(db, claim, undefined, signal);
  if (!poll) return false;
  await finishPoll(poll);
  return true;
}

export const rssHostConcurrency = 2;

export function rssConcurrency(value = process.env.SNATCH_RSS_CONCURRENCY) {
  if (value === undefined) return 4;
  if (!/^[1-8]$/.test(value)) throw new Error('SNATCH_RSS_CONCURRENCY must be an integer from 1 to 8');
  return Number(value);
}

export function createRssQueue(db: Database, concurrency: number, signal: AbortSignal, claim: ClaimRssPoll = key => claimPollInNode(db, key)) {
  if (concurrency === 1) return { next: () => pollOne(db, claim, signal), drain: async () => {} };

  const sources = new Map<string, number>();
  const jobs = new Set<Promise<void>>();
  const completed = new EventEmitter();
  const hops = new Map<string, { active: number; events: EventEmitter }>();
  const readHop: ReadHop = async (url, signal, read) => {
    const host = pollHost(url);
    let slot = hops.get(host);
    while (slot && slot.active >= rssHostConcurrency) {
      await once(slot.events, 'release', { signal });
      slot = hops.get(host);
    }
    signal.throwIfAborted();
    if (!slot) {
      slot = { active: 0, events: new EventEmitter() };
      hops.set(host, slot);
    }
    slot.active++;
    try {
      return await read();
    } finally {
      if (--slot.active === 0) hops.delete(host);
      slot.events.emit('release');
    }
  };

  return {
    async next() {
      while (!signal.aborted) {
        if (jobs.size < concurrency) {
          const poll = await findAndClaimPoll(db, claim, address =>
            (sources.get(pollHost(address)) ?? 0) < rssHostConcurrency, signal);
          if (poll) {
            const host = pollHost(poll.address);
            sources.set(host, (sources.get(host) ?? 0) + 1);
            const job = finishPoll(poll, readHop).catch(() => {
              console.error('Worker could not process an RSS poll');
            }).finally(() => {
              const remaining = sources.get(host)! - 1;
              if (remaining) sources.set(host, remaining);
              else sources.delete(host);
              jobs.delete(job);
              completed.emit('poll');
            });
            jobs.add(job);
            return true;
          }
        }
        if (!jobs.size) break;
        const wake = jobs.size < concurrency ? AbortSignal.any([signal, AbortSignal.timeout(1_000)]) : signal;
        await once(completed, 'poll', { signal: wake }).catch(() => undefined);
      }
      return false;
    },
    async drain() { await Promise.all(jobs); },
  };
}
