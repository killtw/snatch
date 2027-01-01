import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

const execFileAsync = promisify(execFile);
const rustApi = process.env.SNATCH_RUST_API_BINARY;
assert.ok(rustApi);
assert.ok(process.env.SNATCH_NODE_BASELINE);
const { Database, migrate } = await import(pathToFileURL(join(process.env.SNATCH_NODE_BASELINE, 'apps/api/dist/db.js')));

async function verifyNodeReopen(t, legacy) {
  const dir = await mkdtemp(join(tmpdir(), 'snatch-reopen-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'fixture.db');
  if (legacy) {
    const baseline = await readFile(new URL('../../packages/sqlite-migrations/migrations/001_baseline.sql', import.meta.url), 'utf8');
    const db = new DatabaseSync(path);
    try {
      db.exec(baseline);
      db.exec(`CREATE TABLE schema_migrations (name TEXT PRIMARY KEY NOT NULL);
        INSERT INTO schema_migrations VALUES ('001_baseline.sql');`);
    } finally {
      db.close();
    }
  }
  await execFileAsync(rustApi, ['migrate'], {
    cwd: dir,
    timeout: 5000,
    env: {
      SNATCH_RUST_API_DATABASE_PATH: path,
      SNATCH_RUST_API_DATABASE_WRITE: 'true',
    },
  });
  const fresh = new Database(path);
  try {
    await fresh.query("INSERT INTO tenants VALUES ('reader')");
    await fresh.query("INSERT INTO sources (tenant_id, kind, address, title) VALUES ('reader', 'rss', 'https://example.test/feed', 'Fixture')");
  } finally {
    await fresh.end();
  }

  const node = new Database(path);
  try {
    await migrate(node);
    assert.deepEqual((await node.query('SELECT name FROM schema_migrations ORDER BY name')).rows, [
      { name: '001_baseline.sql' }, { name: '002_ebook_cover_key.sql' }, { name: '003_book_cleanup_lease.sql' },
    ]);
    assert.deepEqual((await node.query('SELECT title FROM sources')).rows, [{ title: 'Fixture' }]);
    assert.deepEqual((await node.query('PRAGMA foreign_key_check')).rows, []);
    assert.deepEqual((await node.query('PRAGMA integrity_check')).rows, [{ integrity_check: 'ok' }]);
  } finally {
    await node.end();
  }
}

test('both runners share the real baseline and Node can reopen a Rust database', { timeout: 15000 }, t => verifyNodeReopen(t, false));
test('Node can reopen a legacy database upgraded by Rust', { timeout: 15000 }, t => verifyNodeReopen(t, true));
