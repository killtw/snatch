import { randomUUID } from 'node:crypto';
import { validateDestination } from '@snatch/ingest';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { z } from 'zod';
import type { ApiEnv } from './app.js';
import { askAi, manualAi, readAi, readConfig } from './ai-jobs.js';
import { AiError, configFields, keyContext, requireSecureKeyTransport } from './ai-provider.js';
import type { AiConfig } from './ai-provider.js';
import { transaction, type Database } from './db.js';
import { sealSecret } from './secrets.js';

export { workAi } from './ai-jobs.js';

const text = (max: number) => z.string().trim().max(max).refine((s) => !s.includes('\0'));
const url = text(2_048).transform((input, ctx) => {
  if (!input) return '';
  try {
    const parsed = new URL(input);
    if (['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password &&
      !parsed.href.includes('?') && !parsed.href.includes('#')) return parsed.href.replace(/\/+$/, '');
  } catch {}
  ctx.addIssue({ code: 'custom', message: 'Invalid provider URL' });
  return z.NEVER;
});
const settingsSchema = z.strictObject({
  baseUrl: url.nullable().transform((value) => value ?? ''),
  chatModel: text(200).nullable().transform((value) => value ?? ''),
  apiKey: z.string().trim().max(4_096).regex(/^[!-~]*$/).nullish(),
  autoSummarize: z.boolean(),
  autoTag: z.boolean(),
}).refine(({ baseUrl, chatModel, apiKey, autoSummarize, autoTag }) =>
  baseUrl ? !!chatModel : !chatModel && !apiKey && !autoSummarize && !autoTag);
const askSchema = z.strictObject({ question: text(2_000).refine(Boolean) });

async function readJson<T>(c: Context, schema: z.ZodType<T>) {
  if (c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return null;
  const parsed = schema.safeParse(await c.req.json().catch(() => undefined));
  return parsed.success ? parsed.data : null;
}

function publicConfig(config?: AiConfig) {
  return {
    baseUrl: config?.baseUrl ?? '',
    chatModel: config?.chatModel ?? '',
    keyConfigured: !!config?.keyCiphertext,
    autoSummarize: config?.autoSummarize ?? false,
    autoTag: config?.autoTag ?? false,
  };
}

async function saveConfig(db: Database, tenantId: string, input: z.output<typeof settingsSchema>) {
  if (input.baseUrl) {
    try {
      await validateDestination(input.baseUrl, 'fetch');
    } catch {
      throw new AiError('Provider URL is unavailable or disallowed', 400);
    }
  }
  return transaction(db, async (client) => {
    const previous = await readConfig(client, tenantId);
    let keyCiphertext = previous?.keyCiphertext ?? null;
    if (!input.baseUrl || input.apiKey === null || input.apiKey === '') {
      keyCiphertext = null;
    } else if (input.apiKey !== undefined) {
      try {
        keyCiphertext = sealSecret(input.apiKey, keyContext(tenantId, input.baseUrl));
      } catch {
        throw new AiError('AI encryption key is unavailable or invalid', 503);
      }
    } else if (keyCiphertext && previous && new URL(previous.baseUrl).origin !== new URL(input.baseUrl).origin) {
      throw new AiError('Provide a new API key or clear the existing key when changing provider origin', 409);
    }
    if (keyCiphertext) requireSecureKeyTransport(input.baseUrl);
    if (previous && input.baseUrl === previous.baseUrl && keyCiphertext === previous.keyCiphertext && input.chatModel === previous.chatModel &&
      input.autoSummarize === previous.autoSummarize && input.autoTag === previous.autoTag) return previous;
    const revision = randomUUID();
    const { rows: [config] } = await client.query<AiConfig>(
      'INSERT INTO ai_configs (tenant_id, base_url, chat_model, key_ciphertext, auto_summarize, auto_tag, revision) ' +
      'VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (tenant_id) DO UPDATE SET ' +
      'base_url = EXCLUDED.base_url, chat_model = EXCLUDED.chat_model, ' +
      'key_ciphertext = EXCLUDED.key_ciphertext, auto_summarize = EXCLUDED.auto_summarize, auto_tag = EXCLUDED.auto_tag, ' +
      'revision = EXCLUDED.revision RETURNING ' + configFields,
      [tenantId, input.baseUrl, input.chatModel, keyCiphertext, input.autoSummarize, input.autoTag, revision],
    );
    return config!;
  });
}

export function aiRoutes(db: Database) {
  const routes = new Hono<ApiEnv>();
  routes.onError((error, c) => {
    if (error instanceof AiError) return c.json({ error: error.message }, error.status);
    return c.json({ error: 'Could not process AI request' }, 500);
  });
  routes.use('/config', async (c, next) => {
    if (c.var.actor.kind !== 'member') return c.json({ error: 'Insufficient permission' }, 403);
    await next();
  });
  routes.get('/config', async (c) => c.json(publicConfig(await readConfig(db, c.var.actor.tenantId))));
  routes.put('/config', async (c) => {
    const input = await readJson(c, settingsSchema);
    if (!input) return c.json({ error: 'Invalid AI settings' }, 400);
    return c.json(publicConfig(await saveConfig(db, c.var.actor.tenantId, input)));
  });
  routes.get('/items/:id', async (c) => {
    const id = z.uuid().toLowerCase().safeParse(c.req.param('id'));
    if (!id.success) return c.json({ error: 'Item not found' }, 404);
    const result = await readAi(db, c.var.actor.tenantId, id.data);
    return result ? c.json(result) : c.json({ error: 'Item not found' }, 404);
  });
  for (const kind of ['summary', 'tags'] as const) {
    routes.post('/items/:id/' + kind, async (c) => {
      const id = z.uuid().toLowerCase().safeParse(c.req.param('id'));
      if (!id.success) return c.json({ error: 'Item not found' }, 404);
      const force = kind === 'summary' && (await c.req.json<{ force?: boolean }>().catch(() => null))?.force === true;
      return c.json(await manualAi(db, c.var.actor.tenantId, id.data, kind, force));
    });
  }
  routes.post('/items/:id/ask', async (c) => {
    const id = z.uuid().toLowerCase().safeParse(c.req.param('id'));
    if (!id.success) return c.json({ error: 'Item not found' }, 404);
    const body = await readJson(c, askSchema);
    if (!body) return c.json({ error: 'Enter a question' }, 400);
    return c.json({ answer: await askAi(db, c.var.actor.tenantId, id.data, body.question) });
  });
  return routes;
}
