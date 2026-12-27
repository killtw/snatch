import { Hono } from 'hono';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { createMiddleware } from 'hono/factory';
import { z } from 'zod';
import type { Database } from './db.js';
import {
  authenticate, credentials, createSession, createToken, listTokens, login, revokeSession,
  revokeToken, sessionLifetime, signup, signupEnabled,
} from './auth.js';
import type { Actor, AuthConfig, Member } from './auth.js';
import {
  createItem, fetchFullContent, getItem, itemPageLimit, itemPageOffset, itemPatch, itemSort, listItems, listTags, location, nonNul,
  markAllRead, markAllReadScope, pasteItem, refetchItem, tag, updateItem,
} from './items.js';

import { feedRoutes, sourceRoutes } from './feeds.js';
import { emailWebhooks, aliasRoutes } from './email.js';
import { bookRoutes } from './books.js';
import { aiRoutes } from './ai.js';
import { mcpRoutes } from './mcp.js';
import { outboundRoutes } from './outbound.js';

const sessionCookie = 'snatch_session';
const scopes = z.enum(['read_only', 'read_write']);
const idSchema = z.uuid().toLowerCase();
const querySchema = z.object({
  sourceId: z.uuid().toLowerCase().optional(),
  location: z.preprocess((value) => value === '' ? undefined : value, location.optional()),
  tag: z.preprocess((value) => value === '' ? undefined : value, tag.optional()),
  q: z.string().trim().max(400).refine(nonNul).optional(),
  sort: itemSort.optional(),
  limit: z.string().regex(/^[0-9]+$/).transform(Number).pipe(itemPageLimit).optional(),
  offset: z.string().regex(/^[0-9]+$/).transform(Number).pipe(itemPageOffset).optional(),
});
const urlSchema = z.object({
  url: z.string().trim().max(8192).refine(nonNul).pipe(z.url({ protocol: /^https?$/ })).transform((value) => new URL(value))
    .refine((url) => !url.username && !url.password),
});
const pasteSchema = z.object({ text: z.string().trim().min(1).max(200_000).refine(nonNul) });
const tokenSchema = z.object({ name: tag, scope: scopes });
export type ApiEnv = { Variables: { actor: Actor } };

async function readJson<T>(c: Context, schema: z.ZodType<T>) {
  const contentType = c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase();
  if (contentType !== 'application/json') return null;
  const parsed = schema.safeParse(await c.req.json().catch(() => undefined));
  return parsed.success ? parsed.data : null;
}

function setMemberCookie(c: Context, value: string) {
  setCookie(c, sessionCookie, value, {
    path: '/', httpOnly: true, sameSite: 'Strict', secure: isHttps(c), maxAge: sessionLifetime,
  });
}

function isHttps(c: Context): boolean {
  return new URL(c.req.url).protocol === 'https:' || c.req.header('X-Forwarded-Proto') === 'https';
}

function authenticatedResponse(member: Member) {
  return { user: { email: member.email } };
}

function sameOrigin(c: Context): boolean {
  const site = c.req.header('Sec-Fetch-Site');
  if (site) return site === 'same-origin' || site === 'none';
  const origin = c.req.header('Origin');
  const url = new URL(c.req.url);
  if (isHttps(c)) url.protocol = 'https:';
  return !origin || origin === url.origin;
}

export function createApp(db: Database, config: AuthConfig) {
  const app = new Hono<ApiEnv>();
  const api = new Hono<ApiEnv>();
  api.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) && !sameOrigin(c)) {
      return c.json({ error: 'Cross-origin request' }, 403);
    }
    await next();
  });
  const limitBody = bodyLimit({ maxSize: 1_250_000, onError: (c) => c.json({ error: 'Request too large' }, 413) });
  api.use('*', (c, next) => c.req.path === '/api/books/upload' && c.req.method === 'POST' ? next() : limitBody(c, next));
  api.route('/webhooks/email', emailWebhooks(db));

  api.get('/health', (c) => c.json({ status: 'ok' }));
  api.get('/auth/me', async (c) => {
    const actor = await authenticate(db, config, c.req.header('Authorization'), getCookie(c, sessionCookie));
    return c.json({ user: actor?.kind === 'member' ? { email: actor.email } : null, allowSignup: signupEnabled(config) });
  });

  api.post('/auth/login', async (c) => {
    const input = await readJson(c, credentials);
    if (!input) return c.json({ error: 'Invalid credentials' }, 400);
    const member = await login(db, config, input);
    if (!member) return c.json({ error: 'Invalid email or password' }, 401);
    setMemberCookie(c, await createSession(db, member));
    return c.json(authenticatedResponse(member));
  });

  api.post('/auth/signup', async (c) => {
    if (!signupEnabled(config)) return c.json({ error: 'Signup is disabled' }, 403);
    const input = await readJson(c, credentials);
    if (!input) return c.json({ error: 'Invalid credentials' }, 400);
    const member = await signup(db, input);
    if (!member) return c.json({ error: 'Email is already registered' }, 409);
    setMemberCookie(c, await createSession(db, member));
    return c.json(authenticatedResponse(member), 201);
  });

  api.post('/auth/logout', async (c) => {
    await revokeSession(db, getCookie(c, sessionCookie));
    deleteCookie(c, sessionCookie, { path: '/', sameSite: 'Strict', secure: isHttps(c) });
    return c.body(null, 204);
  });

  const requireActor = createMiddleware<ApiEnv>(async (c, next) => {
    const actor = await authenticate(db, config, c.req.header('Authorization'), getCookie(c, sessionCookie));
    if (!actor) return c.json({ error: 'Authentication required' }, 401);
    if (actor.kind === 'token' && actor.scope === 'read_only' && !['GET', 'HEAD'].includes(c.req.method)) {
      return c.json({ error: 'Insufficient permission' }, 403);
    }
    c.set('actor', actor);
    await next();
  });
  api.use('/items/*', requireActor);
  api.use('/tags', requireActor);
  api.use('/feeds/*', requireActor);
  api.use('/sources/*', requireActor);
  api.route('/sources', sourceRoutes(db));
  api.use('/email/*', requireActor);
  api.use('/books/*', requireActor);
  api.use('/ai/*', requireActor);
  api.use('/outbound/*', requireActor, async (c, next) => {
    if (c.var.actor.kind !== 'member') return c.json({ error: 'Insufficient permission' }, 403);
    await next();
  });
  api.route('/ai', aiRoutes(db));
  api.route('/outbound', outboundRoutes(db));
  api.route('/feeds', feedRoutes(db));
  api.route('/email', aliasRoutes(db));
  api.route('/books', bookRoutes(db));
  api.use('/tokens/*', requireActor, async (c, next) => {
    if (c.var.actor.kind !== 'member') return c.json({ error: 'Insufficient permission' }, 403);
    await next();
  });

  api.get('/items', async (c) => {
    const query = querySchema.safeParse(c.req.query());
    if (!query.success) return c.json({ error: 'Invalid item filters' }, 400);
    const { limit, offset, ...filters } = query.data;
    const page = { limit: limit ?? (offset === undefined ? 100 : 25), offset: offset ?? 0 };
    return c.json(await listItems(db, c.var.actor.tenantId, filters, page, c.req.query('fields') === 'summary'));
  });

  api.get('/items/:id', async (c) => {
    const { success, data: id } = idSchema.safeParse(c.req.param('id'));
    if (!success) return c.json({ error: 'Item not found' }, 404);
    const item = await getItem(db, c.var.actor.tenantId, id);
    return item ? c.json(item) : c.json({ error: 'Item not found' }, 404);
  });

  api.post('/items', async (c) => {
    const input = await readJson(c, urlSchema);
    if (!input) return c.json({ error: 'Enter an HTTP or HTTPS URL without credentials' }, 400);
    const id = await createItem(db, c.var.actor.tenantId, input.url.href);
    return c.json({ id }, 201);
  });

  api.post('/items/mark-all-read', async (c) => {
    const scope = await readJson(c, markAllReadScope);
    if (!scope) return c.json({ error: 'Invalid mark-all-read scope' }, 400);
    return c.json({ updatedCount: await markAllRead(db, c.var.actor.tenantId, scope) });
  });

  api.patch('/items/:id', async (c) => {
    const { success, data: id } = idSchema.safeParse(c.req.param('id'));
    if (!success) return c.json({ error: 'Item not found' }, 404);
    const patch = await readJson(c, itemPatch);
    if (!patch) return c.json({ error: 'Invalid item update' }, 400);
    const item = await updateItem(db, c.var.actor.tenantId, id, patch, c.req.query('fields') === 'summary');
    return item ? c.json(item) : c.json({ error: 'Item not found' }, 404);
  });

  api.get('/tags', async (c) => c.json(await listTags(db, c.var.actor.tenantId)));

  api.post('/items/:id/full-content', async (c) => {
    const { success, data: id } = idSchema.safeParse(c.req.param('id'));
    if (!success) return c.json({ error: 'Item not found' }, 404);
    const input = c.req.raw.body ? await readJson(c, z.strictObject({ browserOnly: z.boolean().optional() })) : {};
    if (!input) return c.json({ error: 'Invalid full content request' }, 400);
    const item = await fetchFullContent(db, c.var.actor.tenantId, id, input.browserOnly ?? false);
    if (!item) return c.json({ error: 'RSS article with a valid URL not found' }, 404);
    return c.json(item, item.fullContentStatus === 'pending' ? 202 : 200);
  });

  api.post('/items/:id/refetch', async (c) => {
    const { success, data: id } = idSchema.safeParse(c.req.param('id'));
    if (!success) return c.json({ error: 'Item not found' }, 404);
    const item = await refetchItem(db, c.var.actor.tenantId, id);
    return item ? c.json(item, 202) : c.json({ error: 'Item not found' }, 404);
  });

  api.post('/items/:id/paste', async (c) => {
    const { success, data: id } = idSchema.safeParse(c.req.param('id'));
    if (!success) return c.json({ error: 'Item not found' }, 404);
    const input = await readJson(c, pasteSchema);
    if (!input) return c.json({ error: 'Enter plain text' }, 400);
    const item = await pasteItem(db, c.var.actor.tenantId, id, input.text);
    return item ? c.json(item) : c.json({ error: 'Item not found' }, 404);
  });

  api.get('/tokens', async (c) => c.json(await listTokens(db, c.var.actor.tenantId)));
  api.post('/tokens', async (c) => {
    const input = await readJson(c, tokenSchema);
    if (!input) return c.json({ error: 'Invalid token name or scope' }, 400);
    return c.json(await createToken(db, c.var.actor.tenantId, input.name, input.scope), 201);
  });
  api.delete('/tokens/:id', async (c) => {
    const { success, data: id } = idSchema.safeParse(c.req.param('id'));
    if (!success || !(await revokeToken(db, c.var.actor.tenantId, id))) return c.json({ error: 'Token not found' }, 404);
    return c.body(null, 204);
  });

  app.route('/api', api);
  app.route('/mcp', mcpRoutes(db, config));
  app.all('/api/*', (c) => c.json({ error: 'API endpoint not found' }, 404));
  app.onError((_error, c) => c.json({ error: 'Internal server error' }, 500));
  return app;
}
