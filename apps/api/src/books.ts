import { randomUUID } from 'node:crypto';
import { ReadableStream } from 'node:stream/web';
import { fetchResource } from '@snatch/ingest';
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Pool } from 'pg';
import { z } from 'zod';
import type { ApiEnv } from './app.js';
import { extractBook, InvalidBook, validateBook } from './book-format.js';
import type { BookFormat, BookKind, Cover } from './book-format.js';
import { BookTooLarge, streamFile, uploadLimit, withStagedBook } from './book-staging.js';
import { bookStorage } from './book-storage.js';
import type { BookFile, StorageAdapter } from './book-storage.js';
import { transaction } from './db.js';

const idSchema = z.uuid();
const urlSchema = z.strictObject({
  url: z.string().trim().max(8192).pipe(z.url({ protocol: /^https?$/ })).transform((value) => new URL(value))
    .refine((url) => !url.username && !url.password),
});
const progressSchema = z.union([
  z.strictObject({ page: z.number().int().min(1).max(100_000) }),
  z.strictObject({ cfi: z.string().max(2048).regex(/^epubcfi\([\s\S]+\)$/).refine((value) => !/\p{Cc}/u.test(value)) }),
]);
const mime = { pdf: 'application/pdf', epub: 'application/epub+zip' };
const slots = 2;
let receiving = 0;

async function json<T>(c: Context<ApiEnv>, schema: z.ZodType<T>): Promise<T | null> {
  if (c.req.header('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return null;
  const parsed = schema.safeParse(await c.req.json().catch(() => undefined));
  return parsed.success ? parsed.data : null;
}

function filename(raw: string | undefined) {
  try {
    return decodeURIComponent(raw ?? '').replace(/[\\/]/g, '/').split('/').at(-1)!
      .replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, '').trim().slice(0, 255).toWellFormed();
  } catch {
    return '';
  }
}

function ebookName(file: string, kind: BookKind) {
  if (file.toLowerCase().endsWith('.' + kind) && file.length > kind.length + 1) return file;
  const base = file.replace(/\.(pdf|epub)$/i, '').replace(/^\.+$|^ +$|[. ]+$/gu, '');
  return (base || 'book') + '.' + kind;
}

function attachment(name: string, kind: BookKind) {
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (symbol) => '%' + symbol.charCodeAt(0).toString(16).toUpperCase());
  return 'attachment; filename="book.' + kind + '"; filename*=UTF-8\'\'' + encoded;
}

async function addBook(db: Pool, storage: StorageAdapter, tenantId: string, sourceUrl: string, name: string,
  body: ReadableStream<Uint8Array> | Buffer, limit: number) {
  const id = randomUUID();
  await withStagedBook(body, limit, async (path, size) => {
    const { kind, pageCount } = await validateBook(path);
    const safeName = ebookName(name, kind);
    const address = { tenantId, id, variant: 'original' } as const;
    await storage.put(address, streamFile(path, size));
    try {
      await transaction(db, async (client) => {
        await client.query('INSERT INTO items (tenant_id, id, kind, url, title) VALUES ($1, $2, $3, $4, $5)',
          [tenantId, id, kind, sourceUrl, safeName]);
        await client.query('INSERT INTO ebooks (tenant_id, item_id, filename, byte_length, page_count) VALUES ($1, $2, $3, $4, $5)',
          [tenantId, id, safeName, size, pageCount]);
        await client.query('INSERT INTO ebook_jobs (tenant_id, item_id) VALUES ($1, $2)', [tenantId, id]);
      });
    } catch (error) {
      await storage.remove(address).catch(() => undefined);
      throw error;
    }
  });
  return { id };
}

type BookRow = {
  id: string; kind: BookKind; title: string; filename: string; author: string | null;
  page: number | null; cfi: string | null; pageCount: number | null; coverType: Cover['type'] | null;
};

async function book(db: Pool, tenantId: string, id: string) {
  const { rows: [row] } = await db.query<BookRow>(
    'SELECT i.id, i.kind, i.title, b.filename, b.author, b.page, b.cfi, b.page_count AS "pageCount", b.cover_type AS "coverType" ' +
    'FROM ebooks b JOIN items i ON i.tenant_id = b.tenant_id AND i.id = b.item_id WHERE b.tenant_id = $1 AND b.item_id = $2',
    [tenantId, id]);
  return row;
}

function notFound(c: Context<ApiEnv>) {
  return c.json({ error: 'Book not found' }, 404);
}

async function sendFile(c: Context<ApiEnv>, file: BookFile, headers: Record<string, string>) {
  const downloadHeaders = {
    'Content-Length': String(file.size), 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "sandbox; default-src 'none'", ...headers,
  };
  if (c.req.method === 'HEAD') {
    await file.stream.cancel();
    return c.body(null, 200, downloadHeaders);
  }
  return c.body(file.stream, 200, downloadHeaders);
}

function saveError(c: Context<ApiEnv>, error: unknown) {
  if (error instanceof BookTooLarge) return c.json({ error: 'Book is too large' }, 413);
  if (error instanceof InvalidBook) return c.json({ error: 'Expected a valid PDF or EPUB' }, 415);
  if (error instanceof Error && error.name === 'AbortError') return c.json({ error: 'Upload timed out' }, 408);
  throw error;
}

export function bookRoutes(db: Pool, storage: StorageAdapter = bookStorage) {
  const routes = new Hono<ApiEnv>();
  routes.use('*', async (c, next) => {
    if (c.req.method !== 'POST') return next();
    if (receiving >= slots) return c.json({ error: 'Book uploads are busy; retry shortly' }, 503);
    receiving++;
    try {
      return await next();
    } finally {
      receiving--;
    }
  });

  routes.post('/upload', async (c) => {
    const limit = uploadLimit();
    if (Number(c.req.header('Content-Length')) > limit) return c.json({ error: 'Book is too large' }, 413);
    const body = c.req.raw.body as ReadableStream<Uint8Array> | null;
    if (!body) return c.json({ error: 'Book file is required' }, 400);
    try {
      const result = await addBook(db, storage, c.var.actor.tenantId, '', filename(c.req.header('X-Filename')), body, limit);
      return c.json(result, 201);
    } catch (error) {
      return saveError(c, error);
    }
  });

  routes.post('/import', async (c) => {
    const input = await json(c, urlSchema);
    if (!input) return c.json({ error: 'Enter an HTTP or HTTPS URL without credentials' }, 400);
    const limit = uploadLimit();
    let response: Awaited<ReturnType<typeof fetchResource>>;
    try {
      response = await fetchResource(input.url.href, { limit });
    } catch (error) {
      if (error instanceof Error && /^(?:Response too large|Encoded response too large|Ingestion transfer limit exceeded)$/.test(error.message)) {
        return c.json({ error: 'Book is too large' }, 413);
      }
      return c.json({ error: 'Unable to download book from URL' }, 422);
    }
    if (response.status < 200 || response.status >= 300) return c.json({ error: 'Unable to download book from URL' }, 422);
    try {
      const result = await addBook(db, storage, c.var.actor.tenantId, response.url.href, filename(response.url.pathname.split('/').at(-1)),
        response.body, limit);
      return c.json(result, 201);
    } catch (error) {
      return saveError(c, error);
    }
  });

  routes.get('/:id', async (c) => {
    const parsed = idSchema.safeParse(c.req.param('id'));
    if (!parsed.success) return notFound(c);
    const row = await book(db, c.var.actor.tenantId, parsed.data);
    if (!row) return notFound(c);
    const { coverType, ...details } = row;
    return c.json({ ...details, hasCover: coverType !== null });
  });

  routes.get('/:id/file', async (c) => {
    const parsed = idSchema.safeParse(c.req.param('id'));
    if (!parsed.success) return notFound(c);
    const tenantId = c.var.actor.tenantId;
    const row = await book(db, tenantId, parsed.data);
    if (!row) return notFound(c);
    const file = await storage.get({ tenantId, id: row.id, variant: 'original' });
    if (!file) return notFound(c);
    return sendFile(c, file, { 'Content-Type': mime[row.kind], 'Content-Disposition': attachment(row.filename, row.kind) });
  });

  routes.get('/:id/cover', async (c) => {
    const parsed = idSchema.safeParse(c.req.param('id'));
    if (!parsed.success) return notFound(c);
    const tenantId = c.var.actor.tenantId;
    const row = await book(db, tenantId, parsed.data);
    if (!row?.coverType) return notFound(c);
    const file = await storage.get({ tenantId, id: row.id, variant: 'cover' });
    if (!file) return notFound(c);
    return sendFile(c, file, { 'Content-Type': row.coverType });
  });

  routes.patch('/:id/progress', async (c) => {
    const id = idSchema.safeParse(c.req.param('id'));
    if (!id.success) return notFound(c);
    const input = await json(c, progressSchema);
    if (!input) return c.json({ error: 'Invalid book progress' }, 400);
    const tenantId = c.var.actor.tenantId;
    const row = await book(db, tenantId, id.data);
    if (!row) return notFound(c);
    if ('page' in input ? row.kind !== 'pdf' || !row.pageCount || input.page > row.pageCount : row.kind !== 'epub') {
      return c.json({ error: 'Progress does not match this book' }, 400);
    }
    const page = 'page' in input ? input.page : null;
    const cfi = 'cfi' in input ? input.cfi : null;
    await transaction(db, async (client) => {
      if (page !== null && row.pageCount !== null) {
        await client.query('UPDATE items SET progress = $3 WHERE tenant_id = $1 AND id = $2', [tenantId, id.data, page / row.pageCount]);
      }
      await client.query('UPDATE ebooks SET page = $3, cfi = $4 WHERE tenant_id = $1 AND item_id = $2', [tenantId, id.data, page, cfi]);
    });
    return c.json({ page, cfi });
  });
  return routes;
}

type Job = { tenantId: string; itemId: string; attempts: number; byteLength: number } & BookFormat;
const maxAttempts = 3;

export async function extractOne(db: Pool, storage: StorageAdapter = bookStorage): Promise<boolean> {
  const token = randomUUID();
  const { rows: [job] } = await db.query<Job>(
    'WITH candidate AS (SELECT tenant_id, item_id FROM ebook_jobs ' +
    'WHERE available_at <= now() AND (lease_until IS NULL OR lease_until <= now()) ' +
    'ORDER BY available_at, tenant_id, item_id LIMIT 1 FOR UPDATE SKIP LOCKED), ' +
    'claimed AS (UPDATE ebook_jobs j SET lease_token = $1, lease_until = now() + interval \'90 seconds\', attempts = j.attempts + 1 ' +
    'FROM candidate c WHERE j.tenant_id = c.tenant_id AND j.item_id = c.item_id RETURNING j.tenant_id, j.item_id, j.attempts) ' +
    'SELECT c.tenant_id AS "tenantId", c.item_id AS "itemId", c.attempts, i.kind, b.page_count AS "pageCount", ' +
    'b.byte_length AS "byteLength" FROM claimed c ' +
    'JOIN ebooks b ON b.tenant_id = c.tenant_id AND b.item_id = c.item_id ' +
    'JOIN items i ON i.tenant_id = c.tenant_id AND i.id = c.item_id', [token]);
  if (!job) return false;

  const claim = [job.tenantId, job.itemId, token];
  const result = job.attempts <= maxAttempts ? await (async () => {
    const file = await storage.get({ tenantId: job.tenantId, id: job.itemId, variant: 'original' });
    if (!file) return null;
    return withStagedBook(file.stream, job.byteLength, (path, size) => {
      if (size !== job.byteLength) throw new InvalidBook();
      return extractBook(path, job);
    }, 30_000);
  })().catch(() => null) : null;
  if (!result && job.attempts < maxAttempts) {
    await db.query(
      'UPDATE ebook_jobs SET lease_token = NULL, lease_until = NULL, available_at = now() + $4 * interval \'1 second\' ' +
      'WHERE tenant_id = $1 AND item_id = $2 AND lease_token = $3', [...claim, 2 ** job.attempts]);
    return true;
  }

  await transaction(db, async (client) => {
    await client.query('SELECT id FROM items WHERE tenant_id = $1 AND id = $2 FOR NO KEY UPDATE', claim.slice(0, 2));
    await client.query('SELECT item_id FROM ebooks WHERE tenant_id = $1 AND item_id = $2 FOR UPDATE', claim.slice(0, 2));
    const { rowCount } = await client.query('DELETE FROM ebook_jobs WHERE tenant_id = $1 AND item_id = $2 AND lease_token = $3', claim);
    if (!rowCount) return;
    if (result?.cover) {
      const { bytes } = result.cover;
      await storage.put({ tenantId: job.tenantId, id: job.itemId, variant: 'cover' }, {
        size: bytes.length, stream: new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } }),
      });
    }
    await client.query('UPDATE ebooks SET author = $3, cover_type = $4 WHERE tenant_id = $1 AND item_id = $2',
      [job.tenantId, job.itemId, result?.author ?? null, result?.cover?.type ?? null]);
    await client.query('UPDATE items SET status = $3, title = COALESCE($4, title), markdown = COALESCE($5, markdown) ' +
      'WHERE tenant_id = $1 AND id = $2', [job.tenantId, job.itemId, result ? 'ready' : 'blocked', result?.title ?? null, result?.text ?? null]);
  });
  return true;
}
