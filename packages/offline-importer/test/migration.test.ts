import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { migrateToSqlite } from '../src/migrate-pg-to-sqlite.js';

type WithSnapshot = Parameters<typeof migrateToSqlite>[1];
type Snapshot = Parameters<Parameters<WithSnapshot>[0]>[0];
type Table = Parameters<Snapshot['count']>[0];
type Fixtures = Partial<Record<Table, Record<string, unknown>[]>>;

function snapshot(fixtures: Fixtures, counts: Partial<Record<Table, bigint>> = {}): WithSnapshot {
  return read => read({
    async count(table) { return counts[table] ?? BigInt(fixtures[table]?.length ?? 0); },
    async *rows(table) { yield* fixtures[table] ?? []; },
  });
}

async function destination(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'snatch-migration-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, target: join(dir, 'target.db') };
}

const tenantId = '416cc346-7c35-40ea-a67b-a14ee5984721';
const itemId = '63dbb4ff-5177-4791-b883-b82d437d3b44';
const sourceId = '1a84a94e-bb07-4217-b3e5-d8d0d45ece68';
const timestamp = '2024-10-03T12:31:22.043127Z';
const item = {
  tenant_id: tenantId, id: itemId, url: 'https://example.test/item', title: 'Fixture',
  location: 'inbox', is_read: false, tags: JSON.stringify(['news', 'quoted "tag"', null, 'news']), progress: 0.25,
  status: 'ready', html: '<p>Excerpt</p>', markdown: 'Excerpt', created_at: timestamp,
  kind: 'rss', source_id: sourceId, external_id: 'rss:item:1', published_at: null,
  full_html: '<p>Full content</p>', full_markdown: 'Full content', full_content_status: 'ready',
};

test('copies retained values and history without queuing new work, then restores live triggers', async t => {
  const { dir, target } = await destination(t);
  const userId = '78e1c003-d567-493b-8058-72d4681855c6';
  const targetId = 'f3c1f4b5-25b9-4dc8-a538-b3fd3efda5cb';
  const deliveryId = '88831093-47b2-4397-835c-615e2033ff6a';
  const payload = '{"id": "63dbb4ff-5177-4791-b883-b82d437d3b44", "wide_number": 9007199254740993}';
  const fixtures: Fixtures = {
    tenants: [{ tenant_id: tenantId }],
    users: [{ id: userId, tenant_id: tenantId, email: 'sample@example.test', password_hash: 'fixture-hash' }],
    tenant_members: [{ tenant_id: tenantId, user_id: userId }],
    single_user_admin: [{ singleton: true, tenant_id: tenantId, user_id: userId }],
    sessions: [{ token_hash: 'fixture-session-hash', tenant_id: tenantId, user_id: userId, expires_at: timestamp }],
    sources: [{ tenant_id: tenantId, id: sourceId, kind: 'rss', address: 'https://example.test/feed', title: 'Feed',
      auto_inbox: true, title_is_custom: false, fetch_full_content: true }],
    rss_polls: [{ tenant_id: tenantId, source_id: sourceId, available_at: timestamp, failures: 4,
      validator_url: 'https://example.test/feed', etag: 'v4', last_modified: null, lease_token: null, lease_until: null }],
    ai_configs: [{ tenant_id: tenantId, base_url: 'https://example.test/v1', chat_model: 'chat', key_ciphertext: null,
      auto_summarize: true, auto_tag: true, revision: '0c195eb5-4d60-4b7a-ac09-f097f9a1049e' }],
    outbound_targets: [{ tenant_id: tenantId, id: targetId, url: 'https://example.test/webhook',
      signing_secret: 'synthetic-ciphertext', enabled: true, events: '["item.created"]',
      location: null, source_type: null, tag: null, deleted_at: null }],
    items: [item],
    ai_item_results: [{ tenant_id: tenantId, item_id: itemId, summary: 'Saved summary', suggested_tags: '[]' }],
    ai_refetch_results: [{ tenant_id: tenantId, item_id: itemId, summary: null, suggested_tags: '["retained"]' }],
    ai_jobs: [{ tenant_id: tenantId, item_id: itemId, kind: 'tags', automatic: false, available_at: timestamp,
      attempts: 2, lease_token: 'fixture-lease-id', lease_until: timestamp }],
    outbound_deliveries: [{ tenant_id: tenantId, id: deliveryId, target_id: targetId, event: 'item.created', payload,
      status: 'pending', attempts: 3, created_at: timestamp, available_at: timestamp, lease_token: null, lease_until: null }],
    book_cleanup_jobs: [{ tenant_id: tenantId, item_id: itemId, available_at: timestamp }],
  };
  fixtures.items?.push({ ...item, id: '39ac5835-3cbd-4d56-8cd8-0a3cf1828995', external_id: 'rss:item:2',
    created_at: '2024-10-03T12:31:22.043128Z' });
  const report = await migrateToSqlite(target, snapshot(fixtures));
  assert.deepEqual(report.find(row => row.table === 'items'), { table: 'items', source: 2n, target: 2n });
  assert.deepEqual(report.find(row => row.table === 'ebooks'), { table: 'ebooks', source: 0n, target: 0n });
  assert.deepEqual(await readdir(dir), ['target.db']);
  assert.equal((await stat(target)).mode & 0o077, 0);

  const sqlite = new DatabaseSync(target);
  t.after(() => sqlite.close());
  sqlite.function('random_uuid', () => randomUUID());
  const migrations = await readdir(new URL('../../sqlite-migrations/migrations/', import.meta.url));
  assert.deepEqual(
    sqlite.prepare('SELECT name FROM schema_migrations ORDER BY name').all().map(row => row.name),
    migrations.filter(name => name.endsWith('.sql')).sort(),
  );
  const article = sqlite.prepare('SELECT id, source_id, is_read, tags, progress, created_at, published_at, full_markdown FROM items WHERE id = ?').get(itemId);
  assert.deepEqual({ ...article }, {
    id: itemId, source_id: sourceId, is_read: 0, tags: item.tags, progress: 0.25,
    created_at: timestamp, published_at: null, full_markdown: 'Full content',
  });
  assert.deepEqual(sqlite.prepare('SELECT created_at FROM items ORDER BY created_at DESC').all().map(row => row.created_at), [
    '2024-10-03T12:31:22.043128Z', '2024-10-03T12:31:22.043127Z',
  ]);
  assert.deepEqual(JSON.parse(String(article?.tags)), ['news', 'quoted "tag"', null, 'news']);
  assert.equal(sqlite.prepare('SELECT singleton FROM single_user_admin').get()?.singleton, 1);
  assert.equal(sqlite.prepare('SELECT expires_at FROM sessions').get()?.expires_at, timestamp);
  assert.equal(sqlite.prepare('SELECT validator_url FROM rss_polls').get()?.validator_url, 'https://example.test/feed');
  assert.equal(sqlite.prepare('SELECT failures FROM rss_polls').get()?.failures, 4);
  assert.equal(sqlite.prepare('SELECT summary FROM ai_item_results').get()?.summary, 'Saved summary');
  assert.equal(sqlite.prepare('SELECT suggested_tags FROM ai_refetch_results').get()?.suggested_tags, '["retained"]');
  assert.deepEqual(sqlite.prepare('SELECT kind, automatic, attempts, lease_until FROM ai_jobs').all().map(row => ({ ...row })), [
    { kind: 'tags', automatic: 0, attempts: 2, lease_until: timestamp },
  ]);
  assert.deepEqual(sqlite.prepare('SELECT id, payload, attempts FROM outbound_deliveries').all().map(row => ({ ...row })), [
    { id: deliveryId, payload, attempts: 3 },
  ]);
  assert.deepEqual(sqlite.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(sqlite.prepare('PRAGMA integrity_check').get()?.integrity_check, 'ok');

  const newItem = '90afacf8-5791-49f5-a485-829668eec42d';
  sqlite.prepare("INSERT INTO items (tenant_id, id, url, title, status, markdown) VALUES (?, ?, ?, ?, 'ready', 'New')")
    .run(tenantId, newItem, 'https://example.test/new', 'New fixture');
  assert.deepEqual(sqlite.prepare('SELECT kind FROM ai_jobs WHERE item_id = ? ORDER BY kind').all(newItem).map(row => row.kind), ['summary', 'tags']);
  assert.equal(sqlite.prepare('SELECT count(*) AS count FROM outbound_deliveries').get()?.count, 2);
});

test('publishes nothing on source count mismatch or invalid foreign keys', async t => {
  const { dir, target } = await destination(t);
  await assert.rejects(migrateToSqlite(target, snapshot({ tenants: [{ tenant_id: tenantId }] }, { tenants: 2n })), /row count mismatch/i);
  assert.deepEqual(await readdir(dir), []);
  await assert.rejects(migrateToSqlite(target, snapshot({
    users: [{ id: 'orphan', tenant_id: 'missing', email: 'sample@example.test', password_hash: 'fixture-hash' }],
  })), /could not copy users/i);
  assert.deepEqual(await readdir(dir), []);
});

test('preserves existing files and refuses orphaned SQLite sidecars', async t => {
  const { target } = await destination(t);
  const failIfOpened: WithSnapshot = () => { throw new Error('Unexpected source connection'); };
  await writeFile(target + '-wal', 'unrelated sidecar');
  await assert.rejects(migrateToSqlite(target, failIfOpened), /already exists/i);
  await writeFile(target, 'existing database');
  await assert.rejects(migrateToSqlite(target, failIfOpened), /already exists/i);
  assert.equal(await readFile(target, 'utf8'), 'existing database');
  assert.equal(await readFile(target + '-wal', 'utf8'), 'unrelated sidecar');
});

test('publishes only one database when two imports race to the same target', async t => {
  const { dir, target } = await destination(t);
  const results = await Promise.allSettled([
    migrateToSqlite(target, snapshot({ tenants: [{ tenant_id: 'first' }] })),
    migrateToSqlite(target, snapshot({ tenants: [{ tenant_id: 'second' }] })),
  ]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.deepEqual(await readdir(dir), ['target.db']);
  const sqlite = new DatabaseSync(target, { readOnly: true });
  t.after(() => sqlite.close());
  assert.equal(sqlite.prepare('SELECT tenant_id FROM tenants').get()?.tenant_id, results[0]?.status === 'fulfilled' ? 'first' : 'second');
});
