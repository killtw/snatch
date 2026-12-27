import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolCallback } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { Hono } from 'hono';
import { z } from 'zod';
import { authenticate } from './auth.js';
import type { AuthConfig, Scope } from './auth.js';
import type { Database } from './db.js';
import { httpUrl } from './feed-xml.js';
import { FeedSubscriptionError, listSources, subscribeFeed, subscribeInput, unsubscribeFeed } from './feeds.js';
import { createItem, itemPageLimit, itemPageOffset, itemSort, listItemSummaries, listTags, location, maxItemOffset, nonNul, tag } from './items.js';
import { deleteItem, patchItem, readItemChunk } from './mcp-items.js';

const id = z.uuid().toLowerCase();
const page = { offset: itemPageOffset.default(0), limit: itemPageLimit.default(25) };
const filters = {
  location: location.optional().describe('Inbox contains unread items from inbox and feed. Feed contains all items in feed.'),
  tag: tag.optional(), sourceId: id.optional(),
};
const chunk = z.strictObject({
  id, offset: z.number().int().min(0).max(2_147_483_646).default(0).describe('Zero-based Unicode character offset.'),
  limit: z.number().int().min(1).max(16_000).default(8_000).describe('Maximum Markdown characters to return.'),
});
const urlInput = z.strictObject({
  url: z.string().trim().max(8192).refine(nonNul).pipe(z.url({ protocol: /^https?$/ })),
});
const patchInput = z.strictObject({
  id, location: location.optional(), isRead: z.boolean().optional(),
  addTags: z.array(tag).max(100).optional(), removeTags: z.array(tag).max(100).optional(),
});

function result(data: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
}

function toolError(message: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

function paginated<T>(rows: T[], limit: number, offset: number) {
  const end = offset + limit;
  return { items: rows.slice(0, limit), nextOffset: rows.length > limit && end <= maxItemOffset ? end : null };
}

function toolServer(db: Database, tenantId: string, scope: Scope) {
  const server = new McpServer({ name: 'snatch', version: '0.1.0' });

  function register<S extends z.ZodObject>(name: string, description: string, inputSchema: S, destructive: boolean | undefined,
    run: (input: NoInfer<z.output<S>>) => Promise<CallToolResult>) {
    const callback = async (input: z.output<S>) => {
      if (destructive !== undefined && scope !== 'read_write') return toolError('This tool requires a read_write PAT');
      try {
        return await run(input);
      } catch {
        return toolError('Internal server error');
      }
    };
    const annotations = destructive === undefined ? { readOnlyHint: true } : { readOnlyHint: false, destructiveHint: destructive };
    server.registerTool<never, S>(name, { description, inputSchema, annotations }, callback as ToolCallback<S>);
  }

  register('search_items', 'Search saved items by a case-insensitive substring of the title, URL, or ebook author, with optional filters.', z.strictObject({
    q: z.string().trim().min(1).max(400).refine(nonNul), ...filters, ...page,
  }), undefined, async ({ limit, offset, ...filters }) => result(paginated(
    await listItemSummaries(db, tenantId, filters, { limit: limit + 1, offset }), limit, offset,
  )));
  register('list_items', 'List saved items with optional filters and sort. Defaults to newest.', z.strictObject({
    ...filters, ...page, sort: itemSort.optional(),
  }), undefined,
    async ({ limit, offset, ...filters }) => result(paginated(
      await listItemSummaries(db, tenantId, filters, { limit: limit + 1, offset }), limit, offset,
    )));
  register('get_item', 'Read item metadata and a bounded Markdown chunk. Pass nextOffset to read the next chunk.', chunk, undefined,
    async ({ id, offset, limit }) => {
      const item = await readItemChunk(db, tenantId, id, offset, limit);
      return item ? result(item) : toolError('Item not found');
    });
  register('list_tags', 'List saved item tags in alphabetical order.', z.strictObject(page), undefined, async ({ limit, offset }) => {
    const page = paginated(await listTags(db, tenantId, limit + 1, offset), limit, offset);
    return result({ tags: page.items, nextOffset: page.nextOffset });
  });
  register('list_feeds', 'List RSS subscriptions in title order.', z.strictObject(page), undefined, async ({ limit, offset }) => {
    const page = paginated(await listSources(db, tenantId, { kind: 'rss', limit: limit + 1, offset }), limit, offset);
    return result({ feeds: page.items, nextOffset: page.nextOffset });
  });

  register('save_url', 'Save an HTTP or HTTPS URL to the inbox and schedule extraction.', urlInput, false, async ({ url }) => {
    const address = new URL(url);
    if (address.username || address.password) return toolError('Enter an HTTP or HTTPS URL without credentials');
    return result({ id: await createItem(db, tenantId, address.href) });
  });
  register('update_item', 'Set an item location or read state, and add or remove tags. Removal wins if a tag is in both lists.',
    patchInput, true, async ({ id, ...patch }) => {
      const update = await patchItem(db, tenantId, id, patch);
      if (update.status === 'missing') return toolError('Item not found');
      if (update.status === 'too_many_tags') return toolError('An item may have at most 100 tags');
      return result(update.item);
    });
  register('delete_item', 'Permanently delete an item and any original or cover files stored for it.', z.strictObject({ id }), true,
    async ({ id }) => await deleteItem(db, tenantId, id) ? result({ id }) : toolError('Item not found'));
  register('subscribe_feed', 'Subscribe to an RSS or Atom feed and schedule polling.', subscribeInput, false, async ({ url, title }) => {
    const address = httpUrl(url);
    if (!address) return toolError('Enter an HTTP or HTTPS feed URL without credentials');
    try {
      const feed = await subscribeFeed(db, tenantId, address, title);
      return feed ? result(feed) : toolError('Feed is already subscribed');
    } catch (error) {
      if (error instanceof FeedSubscriptionError) return toolError(error.message);
      throw error;
    }
  });
  register('unsubscribe_feed', 'Unsubscribe from an RSS or Atom feed.', z.strictObject({ id }), true,
    async ({ id }) => await unsubscribeFeed(db, tenantId, id) ? result({ id }) : toolError('Feed not found'));
  return server;
}

export function mcpRoutes(db: Database, config: AuthConfig): Hono {
  const routes = new Hono();
  routes.use('/', async (c, next) => {
    await next();
    c.header('Cache-Control', 'no-store');
  });
  routes.all('/', async (c) => {
    const fail = (status: 401 | 403 | 405, message: string) => c.json({
      jsonrpc: '2.0', id: null, error: { code: -32000, message },
    }, status);
    const origin = c.req.header('Origin');
    const url = new URL(c.req.url);
    if (c.req.header('X-Forwarded-Proto') === 'https') url.protocol = 'https:';
    if (origin !== undefined && origin !== url.origin) return fail(403, 'Invalid Origin');

    const authorization = c.req.header('Authorization');
    const actor = authorization ? await authenticate(db, config, authorization) : null;
    if (actor?.kind !== 'token') {
      c.header('WWW-Authenticate', 'Bearer');
      return fail(401, 'A valid PAT is required');
    }
    if (c.req.method !== 'POST') {
      c.header('Allow', 'POST');
      return fail(405, 'Method not allowed');
    }

    const server = toolServer(db, actor.tenantId, actor.scope);
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true, maxRequestBodySize: 65_536 });
    try {
      await server.connect(transport);
      return await transport.handleRequest(c.req.raw);
    } finally {
      await server.close();
    }
  });
  return routes;
}
