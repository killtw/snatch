import { randomBytes, randomUUID } from 'node:crypto';
import { validateDestination } from '@snatch/ingest';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { z } from 'zod';
import type { ApiEnv } from './app.js';
import { transaction } from './db.js';
import type { Database } from './db.js';
import { location, nonNul, tag } from './items.js';
import { signingContext } from './outbound-worker.js';
import { sealSecret } from './secrets.js';

export { deliverOne } from './outbound-worker.js';

const idSchema = z.uuid().transform((id) => id.toLowerCase());
const event = z.enum(['item.created', 'item.updated', 'item.archived']);
const sourceType = z.enum(['web', 'rss', 'email', 'pdf', 'epub']);
const targetInput = z.strictObject({
  url: z.string().trim().min(1).max(8192).refine(nonNul),
  enabled: z.boolean().optional(),
  events: z.array(event).min(1).max(3).transform((events) => [...new Set(events)]),
  location: location.nullable().optional(),
  sourceType: sourceType.nullable().optional(),
  tag: tag.nullable().optional(),
});
const targetPatch = targetInput.partial().refine((input) => Object.keys(input).length > 0);

type Target = {
  id: string;
  url: string;
  enabled: boolean;
  events: z.infer<typeof event>[];
  location: z.infer<typeof location> | null;
  sourceType: z.infer<typeof sourceType> | null;
  tag: string | null;
};
const targetFields = 'id, url, enabled, events, location, source_type AS "sourceType", tag';

async function readJson<T>(c: Context, schema: z.ZodType<T>): Promise<T | undefined> {
  if (c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return undefined;
  const parsed = schema.safeParse(await c.req.json().catch(() => undefined));
  return parsed.success ? parsed.data : undefined;
}

async function validatedUrl(value: string): Promise<string | undefined> {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return undefined;
    url.hash = '';
    if (url.href.length > 8192) return undefined;
    await validateDestination(url.href, 'webhook');
    return url.href;
  } catch {
    return undefined;
  }
}

function sealSigningSecret(secret: string, tenantId: string, id: string) {
  try {
    return sealSecret(secret, signingContext(tenantId, id));
  } catch (error) {
    if (error instanceof Error && error.message === 'Invalid APP_ENCRYPTION_KEY') return null;
    throw error;
  }
}

async function cancelDeliveries(client: Database, tenantId: string, id: string) {
  await client.query(
    "UPDATE outbound_deliveries SET status = 'canceled', lease_token = NULL, lease_until = NULL " +
    "WHERE tenant_id = $1 AND target_id = $2 AND status = 'pending'",
    [tenantId, id],
  );
}

export function outboundRoutes(db: Database): Hono<ApiEnv> {
  const routes = new Hono<ApiEnv>();
  routes.use('*', async (c, next) => {
    const actor = c.get('actor');
    if (!actor) return c.json({ error: 'Authentication required' }, 401);
    if (actor.kind !== 'member') return c.json({ error: 'Insufficient permission' }, 403);
    await next();
  });

  routes.get('/targets', async (c) => {
    const { rows } = await db.query<Target>(
      'SELECT ' + targetFields + ' FROM outbound_targets WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY id',
      [c.var.actor.tenantId],
    );
    return c.json(rows);
  });

  routes.post('/targets', async (c) => {
    const input = await readJson(c, targetInput);
    if (!input) return c.json({ error: 'Invalid webhook target' }, 400);
    const url = await validatedUrl(input.url);
    if (!url) return c.json({ error: 'Invalid webhook destination' }, 400);
    const tenantId = c.var.actor.tenantId;
    const id = randomUUID();
    const secret = randomBytes(32).toString('base64url');
    const sealed = sealSigningSecret(secret, tenantId, id);
    if (!sealed) return c.json({ error: 'Webhook encryption key is unavailable or invalid' }, 503);
    const { rows: [target] } = await db.query<Target>(
      'INSERT INTO outbound_targets (tenant_id, id, url, signing_secret, enabled, events, location, source_type, tag) ' +
      'VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING ' + targetFields,
      [tenantId, id, url, sealed, input.enabled ?? true,
        input.events, input.location ?? null, input.sourceType ?? null, input.tag ?? null],
    );
    return c.json({ ...target, secret }, 201);
  });

  routes.patch('/targets/:id', async (c) => {
    const id = idSchema.safeParse(c.req.param('id'));
    if (!id.success) return c.json({ error: 'Webhook target not found' }, 404);
    const input = await readJson(c, targetPatch);
    if (!input) return c.json({ error: 'Invalid webhook target' }, 400);
    const url = input.url === undefined ? undefined : await validatedUrl(input.url);
    if (input.url !== undefined && !url) return c.json({ error: 'Invalid webhook destination' }, 400);
    const tenantId = c.var.actor.tenantId;
    const target = await transaction(db, async (client) => {
      const { rows: [previous] } = await client.query<{ url: string }>(
        'SELECT url FROM outbound_targets WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL',
        [tenantId, id.data],
      );
      if (!previous) return undefined;
      const { rows: [updated] } = await client.query<Target>(
        'UPDATE outbound_targets SET ' +
        'url = COALESCE($3, url), enabled = COALESCE($4, enabled), events = COALESCE($5, events), ' +
        'location = CASE WHEN $6 THEN $7 ELSE location END, ' +
        'source_type = CASE WHEN $8 THEN $9 ELSE source_type END, tag = CASE WHEN $10 THEN $11 ELSE tag END ' +
        'WHERE tenant_id = $1 AND id = $2 RETURNING ' + targetFields,
        [tenantId, id.data, url, input.enabled, input.events, 'location' in input, input.location,
          'sourceType' in input, input.sourceType, 'tag' in input, input.tag],
      );
      if (updated && (!updated.enabled || updated.url !== previous.url)) {
        await cancelDeliveries(client, tenantId, id.data);
      }
      return updated;
    });
    return target ? c.json(target) : c.json({ error: 'Webhook target not found' }, 404);
  });

  routes.delete('/targets/:id', async (c) => {
    const id = idSchema.safeParse(c.req.param('id'));
    if (!id.success) return c.json({ error: 'Webhook target not found' }, 404);
    const tenantId = c.var.actor.tenantId;
    const removed = await transaction(db, async (client) => {
      const { rowCount } = await client.query(
        'UPDATE outbound_targets SET enabled = false, signing_secret = NULL, deleted_at = now() ' +
        'WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL',
        [tenantId, id.data],
      );
      if (!rowCount) return false;
      await cancelDeliveries(client, tenantId, id.data);
      return true;
    });
    return removed ? c.body(null, 204) : c.json({ error: 'Webhook target not found' }, 404);
  });

  routes.post('/targets/:id/rotate', async (c) => {
    const id = idSchema.safeParse(c.req.param('id'));
    if (!id.success) return c.json({ error: 'Webhook target not found' }, 404);
    const tenantId = c.var.actor.tenantId;
    const secret = randomBytes(32).toString('base64url');
    const sealed = sealSigningSecret(secret, tenantId, id.data);
    if (!sealed) return c.json({ error: 'Webhook encryption key is unavailable or invalid' }, 503);
    const { rowCount } = await db.query(
      'UPDATE outbound_targets SET signing_secret = $3 WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL',
      [tenantId, id.data, sealed],
    );
    return rowCount ? c.json({ secret }) : c.json({ error: 'Webhook target not found' }, 404);
  });

  routes.get('/deliveries', async (c) => {
    const { rows } = await db.query(
      'SELECT id, event, status, attempts, target_id AS "targetId", created_at AS "createdAt" ' +
      'FROM outbound_deliveries WHERE tenant_id = $1 ORDER BY created_at DESC, id DESC LIMIT 100',
      [c.var.actor.tenantId],
    );
    return c.json(rows);
  });
  return routes;
}
