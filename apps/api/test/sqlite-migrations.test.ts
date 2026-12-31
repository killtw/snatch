import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Database, migrate } from '../src/db.js';

const runner = process.env.SNATCH_RUST_MIGRATIONS;
const skip = !runner && 'Set SNATCH_RUST_MIGRATIONS to the built Rust executable';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'snatch-sqlite-migrations-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return {
    path: join(dir, 'fixture.db'),
    async script(name: string, sql: string) {
      const path = join(dir, name);
      await writeFile(path, sql);
      return path;
    },
  };
}

test('both runners share the real baseline and Node can reopen a Rust database', { skip }, async t => {
  const { path } = await fixture(t);
  const fresh = new Database(path);
  try {
    await migrate(fresh, runner);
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
});

test('Rust upgrades a Node database once when independent connections race', { skip }, async t => {
  const { path, script } = await fixture(t);
  const legacy = new Database(path);
  try {
    await migrate(legacy);
    await legacy.query("INSERT INTO tenants VALUES ('reader')");
  } finally {
    await legacy.end();
  }

  const files = [
    await script('004_upgrade.sql', 'ALTER TABLE tenants ADD COLUMN nickname TEXT;'),
    await script('005_backfill.sql', "UPDATE tenants SET nickname = 'kept' WHERE tenant_id = 'reader';"),
  ];
  const first = new Database(path);
  const second = new Database(path);
  try {
    await Promise.all([first.migrateWithRust(runner!, files), second.migrateWithRust(runner!, files)]);
    await first.query("UPDATE tenants SET nickname = 'edited'");
    await second.migrateWithRust(runner!, files);
  } finally {
    await Promise.all([first.end(), second.end()]);
  }

  const node = new Database(path);
  try {
    await migrate(node);
    assert.deepEqual((await node.query('SELECT * FROM tenants')).rows, [{ tenant_id: 'reader', nickname: 'edited' }]);
    assert.deepEqual((await node.query('SELECT name FROM schema_migrations ORDER BY name')).rows, [
      { name: '001_baseline.sql' }, { name: '002_ebook_cover_key.sql' }, { name: '003_book_cleanup_lease.sql' }, { name: '004_upgrade.sql' }, { name: '005_backfill.sql' },
    ]);
  } finally {
    await node.end();
  }
});

test('failed Rust migrations roll back schema, data, and ledger and leave Node usable', { skip }, async t => {
  const { path, script } = await fixture(t);
  const db = new Database(path);
  t.after(() => db.end());
  await migrate(db);
  await db.query("INSERT INTO tenants VALUES ('reader')");
  const patch = await script('002_patch.sql', "CREATE TABLE scratch (id INTEGER); DELETE FROM tenants;");
  const corrupt = await script('003_orphan.sql', "INSERT INTO users VALUES ('user', 'missing', 'user@example.test', 'synthetic');");
  const commit = await script('004_commit.sql', 'COMMIT;');
  await assert.rejects(db.migrateWithRust(runner!, [patch, corrupt]), /003_orphan[.]sql:.*FOREIGN KEY/);
  await assert.rejects(db.migrateWithRust(runner!, [patch, commit]), /004_commit[.]sql:.*not authorized/);
  assert.deepEqual((await db.query("SELECT name FROM sqlite_schema WHERE name = 'scratch'")).rows, []);
  assert.deepEqual((await db.query('SELECT name FROM schema_migrations ORDER BY name')).rows, [
      { name: '001_baseline.sql' }, { name: '002_ebook_cover_key.sql' }, { name: '003_book_cleanup_lease.sql' },
    ]);
  assert.deepEqual((await db.query('SELECT * FROM tenants')).rows, [{ tenant_id: 'reader' }]);
  await assert.rejects(migrate(db, join(tmpdir(), 'nonexistent-snatch-migration-runner')), /ENOENT/);
  await migrate(db);
});
