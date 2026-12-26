import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { transaction } from '../src/db.js';

const connectionString = process.env.TEST_DATABASE_URL;
const migrations = new URL('../migrations/', import.meta.url);

test('013 refreshes only existing AI work for articles with new full content', {
  skip: !connectionString && 'set TEST_DATABASE_URL to a dedicated PostgreSQL database with pgvector', timeout: 20_000,
}, async (t) => {
  const schema = 'snatch_ai_upgrade_' + randomUUID().replaceAll('-', '');
  const control = new pg.Pool({ connectionString });
  const db = new pg.Pool({ connectionString, options: '-c search_path=' + schema + ',public' });
  t.after(async () => {
    await db.end();
    try { await control.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); }
    finally { await control.end(); }
  });
  await control.query('CREATE SCHEMA ' + schema);
  const previousMigrations = (await readdir(migrations))
    .filter((name) => /^\d{3}_\w+\.sql$/.test(name) && name < '013_').sort();
  await transaction(db, async (client) => {
    // Use the migration runner's lock for extensions shared across test schemas.
    await client.query('SELECT pg_advisory_xact_lock(270108806)');
    for (const name of previousMigrations) {
      await client.query(await readFile(new URL(name, migrations), 'utf8'));
    }
  });

  const tenantId = randomUUID();
  const revision = randomUUID();
  const leaseToken = randomUUID();
  const excerpt = 'RSS excerpt';
  const full = 'Article fetched in full';
  const articles = [
    { title: 'result only', fullMarkdown: full, fullStatus: 'ready' },
    { title: 'job only', fullMarkdown: full, fullStatus: 'ready' },
    { title: 'no history', fullMarkdown: full, fullStatus: 'ready' },
    { title: 'blank full content', fullMarkdown: ' \t\n', fullStatus: 'ready' },
    { title: 'identical full content', fullMarkdown: excerpt, fullStatus: 'ready' },
    { title: 'pending full content', fullMarkdown: full, fullStatus: 'pending' },
  ];

  await db.query('INSERT INTO tenants VALUES ($1)', [tenantId]);
  // Insert articles before enabling AI so only the explicit fixtures have history.
  for (const { title, fullMarkdown, fullStatus } of articles) {
    await db.query(
      'INSERT INTO items (tenant_id, id, url, title, status, markdown, full_markdown, full_content_status) ' +
      "VALUES ($1, $2, 'https://example.test/article', $3, 'ready', $4, $5, $6)",
      [tenantId, randomUUID(), title, excerpt, fullMarkdown, fullStatus],
    );
  }
  await db.query(
    'INSERT INTO ai_configs (tenant_id, base_url, chat_model, embedding_model, auto_summarize, auto_tag, revision, embedding_revision) ' +
    "VALUES ($1, 'https://example.test/v1', 'chat', 'embedding', true, false, $2, $2)",
    [tenantId, revision],
  );
  const unchanged = ['blank full content', 'identical full content', 'pending full content'];
  await db.query(
    'INSERT INTO ai_item_results (tenant_id, item_id, summary, suggested_tags) ' +
    "SELECT tenant_id, id, 'Excerpt summary', ARRAY['excerpt'] FROM items WHERE title = ANY($1)",
    [['result only', ...unchanged]],
  );
  await db.query(
    'INSERT INTO ai_jobs (tenant_id, item_id, kind, available_at, attempts, lease_token, lease_until) ' +
    "SELECT tenant_id, id, jobs.kind, now() + interval '1 hour', 2, $1, now() + interval '1 hour' " +
    "FROM items CROSS JOIN (VALUES ('embedding'), ('tags')) AS jobs(kind) WHERE title = 'job only'",
    [leaseToken],
  );
  await db.query(
    'INSERT INTO ai_jobs (tenant_id, item_id, kind, available_at, attempts, lease_token, lease_until) ' +
    "SELECT tenant_id, id, 'tags', now() + interval '1 hour', 2, $1, now() + interval '1 hour' " +
    'FROM items WHERE title = ANY($2)',
    [leaseToken, unchanged],
  );

  await transaction(db, async (client) => {
    await client.query(await readFile(new URL('013_ai_full_content.sql', migrations), 'utf8'));
  });

  const results = await db.query(
    'SELECT title, summary, suggested_tags FROM ai_item_results ' +
    'JOIN items ON (items.tenant_id, items.id) = (ai_item_results.tenant_id, ai_item_results.item_id) ORDER BY title',
  );
  assert.deepEqual(results.rows, unchanged.map((title) => ({ title, summary: 'Excerpt summary', suggested_tags: ['excerpt'] })));

  const jobs = await db.query(
    'SELECT title, ai_jobs.kind, automatic, attempts, lease_token, lease_until IS NULL AS unleased, available_at <= now() AS available ' +
    'FROM ai_jobs JOIN items ON (items.tenant_id, items.id) = (ai_jobs.tenant_id, ai_jobs.item_id) ORDER BY title, ai_jobs.kind',
  );
  const preservedJob = { kind: 'tags', automatic: true, attempts: 2, lease_token: leaseToken, unleased: false, available: false };
  const resetJob = { automatic: true, attempts: 0, lease_token: null, unleased: true, available: true };
  assert.deepEqual(jobs.rows, [
    { title: 'blank full content', ...preservedJob },
    { title: 'identical full content', ...preservedJob },
    { title: 'job only', kind: 'embedding', ...resetJob },
    { title: 'pending full content', ...preservedJob },
    { title: 'result only', kind: 'summary', ...resetJob },
  ]);
});
