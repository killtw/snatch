import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { readAi } from '../src/ai-jobs.js';
import { Database, migrate } from '../src/db.js';

test('SQLite keeps the 013 AI rules when full content becomes available', async (t) => {
  const db = new Database(':memory:');
  t.after(() => db.end());
  await migrate(db);

  const tenantId = randomUUID();
  const excerpt = 'RSS excerpt';
  const full = 'Article fetched in full';
  const cached = { summary: 'Excerpt summary', tags: ['excerpt'] };
  const cases = [
    { title: 'result only', fullMarkdown: full, finish: true, result: true, job: false, changed: true },
    { title: 'job only', fullMarkdown: full, finish: true, result: false, job: true, changed: true },
    { title: 'blank full content', fullMarkdown: ' \t\n', finish: true, result: true, job: true, changed: false },
    { title: 'identical full content', fullMarkdown: excerpt, finish: true, result: true, job: true, changed: false },
    { title: 'pending full content', fullMarkdown: full, finish: false, result: true, job: true, changed: false },
  ];

  await db.query('INSERT INTO tenants VALUES ($1)', [tenantId]);
  await db.query(
    'INSERT INTO ai_configs (tenant_id, base_url, chat_model, auto_summarize, auto_tag, revision) ' +
    "VALUES ($1, 'https://example.test/v1', 'chat', true, false, $2)",
    [tenantId, randomUUID()],
  );
  for (const { title, fullMarkdown, finish, result, job, changed } of cases) {
    const itemId = randomUUID();
    const leaseToken = randomUUID();
    const future = new Date(Date.now() + 3_600_000);
    // A pending refetch with a prior full body does not schedule work on insert.
    await db.query(
      'INSERT INTO items (tenant_id, id, url, kind, title, status, markdown, full_markdown, full_content_status) ' +
      "VALUES ($1, $2, 'https://example.test/article', 'rss', $3, 'ready', $4, $5, 'pending')",
      [tenantId, itemId, title, excerpt, finish ? excerpt : fullMarkdown],
    );
    if (result) {
      await db.query(
        'INSERT INTO ai_item_results (tenant_id, item_id, summary, suggested_tags) VALUES ($1, $2, $3, $4)',
        [tenantId, itemId, cached.summary, cached.tags],
      );
    }
    if (job) {
      await db.query(
        'INSERT INTO ai_jobs (tenant_id, item_id, kind, available_at, attempts, lease_token, lease_until) ' +
        "VALUES ($1, $2, 'tags', $3, 2, $4, $3)",
        [tenantId, itemId, future, leaseToken],
      );
    }
    if (finish) {
      await db.query(
        "UPDATE items SET full_content_status = 'ready', full_markdown = $3 WHERE tenant_id = $1 AND id = $2",
        [tenantId, itemId, fullMarkdown],
      );
    }

    assert.deepEqual(await readAi(db, tenantId, itemId),
      changed ? { summary: null, tags: [], pending: true } : { ...cached, pending: true }, title);
    const { rows } = await db.query(
      'SELECT kind, automatic, attempts, lease_token = $3 AS kept_lease, lease_until, available_at <= now() AS available ' +
      'FROM ai_jobs WHERE tenant_id = $1 AND item_id = $2', [tenantId, itemId, leaseToken],
    );
    assert.deepEqual(rows, changed
      ? [{ kind: 'summary', automatic: true, attempts: 0, kept_lease: null, lease_until: null, available: 1 }]
      : [{ kind: 'tags', automatic: true, attempts: 2, kept_lease: 1, lease_until: future, available: 0 }], title);
  }
});
