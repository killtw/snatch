import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { domainToASCII } from 'node:url';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Pool } from 'pg';
import { z } from 'zod';
import { sanitizeContent } from '@snatch/ingest';
import type { ApiEnv } from './app.js';
import { transaction } from './db.js';

const requestLimit = 1_250_000;
const clockSkewSeconds = 300;
const localPartPattern = /^snatch-[0-9a-f]{36}$/;
const domainPattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const senderLocalPattern = /^[a-z0-9!#$%&'*+/=?^_\x60{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_\x60{|}~-]+)*$/;
const payload = z.object({
  recipient: z.string(),
  sender: z.string(),
  subject: z.string().optional(),
  messageId: z.string().optional(),
  html: z.string().optional(),
  text: z.string().optional(),
});

type Email = {
  localPart: string;
  sender: string;
  title: string;
  externalId: string;
  html: string;
  markdown: string;
};
type Delivery = { tokenHash: string; expiresAt: Date };
type EmailConfig = { domain?: string; cloudflareSecret?: string; mailgunKey?: string };

function configuredDomain(raw: string | undefined): string | null {
  const input = raw?.trim().toLowerCase();
  if (!input || /[:/?#@\\%\s]/.test(input)) return null;
  const domain = domainToASCII(input);
  return domain.length <= 253 && domainPattern.test(domain) ? domain : null;
}

function recipientAlias(address: string, domain: string): string | null {
  if (address.length > 254 || address !== address.trim()) return null;
  const [localPart, host, extra] = address.toLowerCase().split('@');
  return localPart && host === domain && extra === undefined && localPartPattern.test(localPart) ? localPart : null;
}

function mailbox(address: string): string | null {
  const normalized = address.trim().toLowerCase();
  const [local, domain, extra] = normalized.split('@');
  if (!local || !domain || extra !== undefined || local.length > 64 || normalized.length > 254) return null;
  return domainPattern.test(domain) && senderLocalPattern.test(local) ? normalized : null;
}

const hash = (value: string) => createHash('sha256').update(value).digest();
const escapeHtml = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const withoutNul = (text: string) => text.replaceAll('\0', '');

function parseEmail(input: z.infer<typeof payload>, domain: string): Email | null {
  const localPart = recipientAlias(input.recipient, domain);
  const sender = mailbox(input.sender);
  if (!localPart || !sender) return null;
  const title = (withoutNul(input.subject ?? '').trim() || sender).slice(0, 512);
  const html = withoutNul(input.html ?? '').trim();
  const plain = withoutNul(input.text ?? '').trim();
  if (!html && !plain) return null;
  const plainHtml = () => '<p>' + escapeHtml(plain).replace(/\r\n?|\n/g, '<br>') + '</p>';
  let content = sanitizeContent(html || plainHtml());
  if (html && !content.html.trim() && plain) content = sanitizeContent(plainHtml());
  if (!content.html.trim()) return null;
  const messageId = input.messageId?.trim().replace(/^<([^<>]+)>$/, '$1');
  const identity = messageId && /^[!-~]{1,998}$/.test(messageId)
    ? ['message-id', messageId]
    : ['content', title, html, plain];
  return {
    localPart, sender, title, externalId: hash(JSON.stringify(identity)).toString('hex'),
    html: withoutNul(content.html), markdown: withoutNul(content.markdown),
  };
}

function mailgunDelivery(key: string, timestamp: string | undefined, token: string | undefined, signature: string | undefined): Delivery | null {
  if (!timestamp || !/^\d{1,12}$/.test(timestamp) || !token || !/^[!-~]{1,128}$/.test(token)
    || !signature || !/^[0-9a-f]{64}$/i.test(signature)) return null;
  const sentAt = Number(timestamp);
  if (Math.abs(Date.now() / 1000 - sentAt) > clockSkewSeconds) return null;
  const expected = createHmac('sha256', key).update(timestamp + token).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) return null;
  return { tokenHash: hash(token).toString('hex'), expiresAt: new Date((sentAt + clockSkewSeconds) * 1000) };
}

function field(form: FormData, name: string): string | undefined {
  const fields = form.getAll(name);
  return fields.length === 1 && typeof fields[0] === 'string' ? fields[0] : undefined;
}

function messageIdFromHeaders(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const headers: unknown = JSON.parse(value);
    if (!Array.isArray(headers)) return undefined;
    for (const entry of headers) {
      if (Array.isArray(entry) && typeof entry[0] === 'string' && entry[0].toLowerCase() === 'message-id'
        && typeof entry[1] === 'string') return entry[1];
    }
  } catch {
    return undefined;
  }
}

async function storeEmail(db: Pool, email: Email, delivery?: Delivery): Promise<'accepted' | 'unknown-recipient' | 'expired'> {
  return transaction(db, async (client) => {
    const { rows: [alias] } = await client.query<{ tenant_id: string }>(
      'SELECT tenant_id FROM inbound_email_aliases WHERE local_part = $1 FOR SHARE', [email.localPart],
    );
    if (!alias) return 'unknown-recipient';
    if (delivery) {
      await client.query('DELETE FROM mailgun_deliveries WHERE expires_at < clock_timestamp()');
      const { rows: [receipt] } = await client.query<{ fresh: boolean; claimed: boolean }>(
        'WITH delivery AS (SELECT $3::timestamptz >= clock_timestamp() AS fresh), receipt AS (' +
        'INSERT INTO mailgun_deliveries (token_hash, tenant_id, expires_at) SELECT $1, $2, $3::timestamptz ' +
        'FROM delivery WHERE fresh ON CONFLICT DO NOTHING RETURNING 1) ' +
        'SELECT fresh, EXISTS (SELECT 1 FROM receipt) AS claimed FROM delivery',
        [delivery.tokenHash, alias.tenant_id, delivery.expiresAt],
      );
      if (!receipt?.fresh) return 'expired';
      if (!receipt.claimed) return 'accepted';
    }
    const { rows: [source] } = await client.query<{ id: string; auto_inbox: boolean }>(
      "INSERT INTO sources (tenant_id, id, kind, address, title) VALUES ($1, $2, 'email', $3, $3) " +
      'ON CONFLICT (tenant_id, kind, address) DO UPDATE SET address = EXCLUDED.address RETURNING id, auto_inbox',
      [alias.tenant_id, randomUUID(), email.sender],
    );
    if (!source) throw new Error('Could not resolve email source');
    await client.query(
      'INSERT INTO items (tenant_id, id, kind, source_id, external_id, url, title, location, status, html, markdown) ' +
      "VALUES ($1, $2, 'email', $3, $4, '', $5, $6, 'ready', $7, $8) " +
      'ON CONFLICT (tenant_id, source_id, external_id) DO NOTHING',
      [alias.tenant_id, randomUUID(), source.id, email.externalId, email.title, source.auto_inbox ? 'inbox' : 'feed', email.html, email.markdown],
    );
    return 'accepted';
  });
}

export function aliasRoutes(db: Pool, domain = process.env.INBOUND_EMAIL_DOMAIN) {
  const app = new Hono<ApiEnv>();
  const host = configuredDomain(domain);
  const generate = () => 'snatch-' + randomBytes(18).toString('hex');
  app.get('/alias', async (c) => {
    if (!host) return c.json({ address: null });
    const tenantId = c.var.actor.tenantId;
    await db.query('INSERT INTO inbound_email_aliases (tenant_id, local_part) VALUES ($1, $2) ON CONFLICT (tenant_id) DO NOTHING',
      [tenantId, generate()]);
    const { rows: [alias] } = await db.query<{ local_part: string }>('SELECT local_part FROM inbound_email_aliases WHERE tenant_id = $1', [tenantId]);
    return c.json({ address: alias ? alias.local_part + '@' + host : null });
  });
  app.post('/alias/regenerate', async (c) => {
    if (!host) return c.json({ address: null });
    const localPart = generate();
    await db.query('INSERT INTO inbound_email_aliases (tenant_id, local_part) VALUES ($1, $2) ' +
      'ON CONFLICT (tenant_id) DO UPDATE SET local_part = EXCLUDED.local_part', [c.var.actor.tenantId, localPart]);
    return c.json({ address: localPart + '@' + host });
  });
  return app;
}

export function emailWebhooks(db: Pool, config: EmailConfig = {
  domain: process.env.INBOUND_EMAIL_DOMAIN,
  cloudflareSecret: process.env.CLOUDFLARE_EMAIL_WEBHOOK_SECRET,
  mailgunKey: process.env.MAILGUN_SIGNING_KEY,
}) {
  const app = new Hono();
  const domain = configuredDomain(config.domain);
  const cloudflareSecret = config.cloudflareSecret ? hash(config.cloudflareSecret) : undefined;
  const limit = bodyLimit({ maxSize: requestLimit, onError: (c) => c.json({ error: 'Request too large' }, 413) });

  app.post('/cloudflare', async (c, next) => {
    if (!domain || !cloudflareSecret) return c.json({ error: 'Webhook unavailable' }, 404);
    const secret = c.req.header('X-Webhook-Secret');
    if (!secret || !timingSafeEqual(cloudflareSecret, hash(secret))) return c.json({ error: 'Unauthorized webhook' }, 401);
    await next();
  }, limit, async (c) => {
    const type = c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase();
    if (type !== 'application/json') return c.json({ error: 'Unsupported content type' }, 415);
    const parsed = payload.safeParse(await c.req.json().catch(() => undefined));
    const email = domain && parsed.success ? parseEmail(parsed.data, domain) : null;
    if (!email) return c.json({ error: 'Invalid email' }, 400);
    if (await storeEmail(db, email) === 'unknown-recipient') return c.json({ error: 'Unknown recipient' }, 404);
    return c.json({ accepted: true });
  });

  app.post('/mailgun', limit, async (c) => {
    if (!domain || !config.mailgunKey) return c.json({ error: 'Webhook unavailable' }, 404);
    const type = c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase();
    if (type !== 'application/x-www-form-urlencoded' && type !== 'multipart/form-data') {
      return c.json({ error: 'Unsupported content type' }, 415);
    }
    const form = await c.req.formData().catch(() => null);
    if (!form) return c.json({ error: 'Invalid form data' }, 400);
    const delivery = mailgunDelivery(config.mailgunKey, field(form, 'timestamp'), field(form, 'token'), field(form, 'signature'));
    if (!delivery) return c.json({ error: 'Unauthorized webhook' }, 401);
    const from = field(form, 'from') ?? '';
    const fromAddress = /<([^<>]+)>$/.exec(from.trim())?.[1] ?? from;
    const parts = form.getAll('body-html');
    const parsed = payload.safeParse({
      recipient: field(form, 'recipient'),
      sender: mailbox(fromAddress) ?? field(form, 'sender'),
      subject: field(form, 'subject'),
      messageId: field(form, 'Message-Id') ?? messageIdFromHeaders(field(form, 'message-headers')),
      html: parts.every((part) => typeof part === 'string') ? parts.join('\n') : undefined,
      text: field(form, 'body-plain'),
    });
    const email = parsed.success ? parseEmail(parsed.data, domain) : null;
    if (!email) return c.json({ error: 'Invalid email' }, 400);
    const result = await storeEmail(db, email, delivery);
    if (result === 'unknown-recipient') return c.json({ error: 'Unknown recipient' }, 404);
    if (result === 'expired') return c.json({ error: 'Unauthorized webhook' }, 401);
    return c.json({ accepted: true });
  });
  return app;
}
