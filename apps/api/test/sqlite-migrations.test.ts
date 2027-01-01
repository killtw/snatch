import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { Database, migrate } from '../src/db.js';

const execFileAsync = promisify(execFile);
const rustApi = process.env.SNATCH_RUST_API_BINARY;
const skipApi = !rustApi && 'Set SNATCH_RUST_API_BINARY to the built Rust API';
const runner = process.env.SNATCH_TEST_RUST_MIGRATIONS;
const skipRunner = !runner && 'Set SNATCH_TEST_RUST_MIGRATIONS to the built migration fixture runner';

function migrateFixture(path: string, files: string[]) {
  return execFileAsync(runner!, [path, ...files], { env: {} });
}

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

async function verifyNodeReopen(t: TestContext, legacy: boolean) {
  const { path } = await fixture(t);
  if (legacy) {
    const baseline = await readFile(new URL('../../../packages/sqlite-migrations/migrations/001_baseline.sql', import.meta.url), 'utf8');
    const db = new DatabaseSync(path);
    try {
      db.exec(baseline);
      db.exec(`CREATE TABLE schema_migrations (name TEXT PRIMARY KEY NOT NULL);
        INSERT INTO schema_migrations VALUES ('001_baseline.sql');`);
    } finally {
      db.close();
    }
  }
  await execFileAsync(rustApi!, ['migrate'], {
    cwd: tmpdir(),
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

test('both runners share the real baseline and Node can reopen a Rust database', { skip: skipApi }, t => verifyNodeReopen(t, false));
test('Node can reopen a legacy database upgraded by Rust', { skip: skipApi }, t => verifyNodeReopen(t, true));

test('Rust upgrades a Node database once when independent connections race', { skip: skipRunner }, async t => {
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
  await Promise.all([migrateFixture(path, files), migrateFixture(path, files)]);
  const upgraded = new Database(path);
  try {
    assert.deepEqual((await upgraded.query('SELECT nickname FROM tenants')).rows, [{ nickname: 'kept' }]);
    await upgraded.query("UPDATE tenants SET nickname = 'edited'");
    await migrateFixture(path, files);
  } finally {
    await upgraded.end();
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

test('failed Rust migrations roll back schema, data, and ledger and leave Node usable', { skip: skipRunner }, async t => {
  const { path, script } = await fixture(t);
  const db = new Database(path);
  t.after(() => db.end());
  await migrate(db);
  await db.query("INSERT INTO tenants VALUES ('reader')");
  const patch = await script('002_patch.sql', "CREATE TABLE scratch (id INTEGER); DELETE FROM tenants;");
  const corrupt = await script('003_orphan.sql', "INSERT INTO users VALUES ('user', 'missing', 'user@example.test', 'synthetic');");
  const commit = await script('004_commit.sql', 'COMMIT;');
  await assert.rejects(migrateFixture(path, [patch, corrupt]), { stderr: /003_orphan[.]sql:.*FOREIGN KEY/ });
  await assert.rejects(migrateFixture(path, [patch, commit]), { stderr: /004_commit[.]sql:.*not authorized/ });
  assert.deepEqual((await db.query("SELECT name FROM sqlite_schema WHERE name = 'scratch'")).rows, []);
  assert.deepEqual((await db.query('SELECT name FROM schema_migrations ORDER BY name')).rows, [
      { name: '001_baseline.sql' }, { name: '002_ebook_cover_key.sql' }, { name: '003_book_cleanup_lease.sql' },
    ]);
  assert.deepEqual((await db.query('SELECT * FROM tenants')).rows, [{ tenant_id: 'reader' }]);
  await migrate(db);
});
