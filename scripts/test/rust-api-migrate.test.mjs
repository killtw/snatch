import assert from 'node:assert/strict';
import { readFile, readlink, readdir, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fixture, writable } from './rust-api-fixture.mjs';

test('Rust migrate creates a private database outside the checkout and the API opens it', { timeout: 30_000 }, async (t) => {
  const { dir, storage, run, start } = await fixture(t);
  const path = join(storage, 'reader.db');
  const env = { SNATCH_RUST_API_DATABASE_PATH: path };
  for (const settings of [env, writable, { ...env, ...writable, SNATCH_RUST_API_DATABASE_PATH: 'relative.db' }]) {
    run(['migrate'], settings, 1);
  }
  for (const settings of [env, { ...env, ...writable }]) {
    run([], settings, 1);
  }
  assert.deepEqual((await readdir(dir)).sort(), ['reader', 'storage']);
  assert.deepEqual(await readdir(storage), []);

  const migrateEnv = { ...env, ...writable, SNATCH_RUST_API_PORT: 'invalid' };
  run(['migrate'], migrateEnv, 0);
  run(['migrate'], migrateEnv, 0);
  assert.deepEqual(await readdir(storage), ['reader.db']);
  assert.equal((await stat(path)).mode & 0o777, 0o600);

  const { port } = await start(env);
  const response = await fetch('http://127.0.0.1:' + port + '/api/health', { signal: AbortSignal.timeout(5_000), redirect: 'error' });
  assert.equal(response.status, 200);
  await response.body.cancel();
});

test('Rust migrate protects the Reader root and refuses to replace symlinks or non-SQLite files', { timeout: 30_000 }, async (t) => {
  const { root, storage, run } = await fixture(t);
  const readerAlias = join(storage, 'reader');
  const link = join(storage, 'link.db');
  const absent = join(storage, 'absent.db');
  const other = join(storage, 'other.db');
  const orphan = join(storage, 'orphan.db');
  await symlink(root, readerAlias);
  await symlink(absent, link);
  await writeFile(other, 'fixture bytes');
  await writeFile(orphan + '-wal', 'fixture sidecar');
  for (const path of [join(readerAlias, 'hidden.db'), link, other, orphan]) {
    run(['migrate'], { ...writable, SNATCH_RUST_API_DATABASE_PATH: path }, 1);
  }
  await assert.rejects(stat(join(root, 'hidden.db')), { code: 'ENOENT' });
  await assert.rejects(stat(absent), { code: 'ENOENT' });
  await assert.rejects(stat(orphan), { code: 'ENOENT' });
  assert.equal(await readlink(link), absent);
  assert.equal(await readFile(orphan + '-wal', 'utf8'), 'fixture sidecar');
  assert.equal(await readFile(other, 'utf8'), 'fixture bytes');
});

test('Rust migrate upgrades the shared baseline and rolls back all pending SQL on failure', { timeout: 15_000 }, async (t) => {
  const { storage, run } = await fixture(t);
  const path = join(storage, 'legacy.db');
  const baseline = await readFile(new URL('../../packages/sqlite-migrations/migrations/001_baseline.sql', import.meta.url), 'utf8');
  const db = new DatabaseSync(path);
  try {
    db.exec(baseline);
    db.exec(`
      CREATE TABLE schema_migrations (name TEXT PRIMARY KEY NOT NULL);
      INSERT INTO schema_migrations VALUES ('001_baseline.sql');
      INSERT INTO tenants VALUES ('reader');
      INSERT INTO book_cleanup_jobs (tenant_id, item_id) VALUES ('reader', 'legacy-book');
      ALTER TABLE book_cleanup_jobs ADD COLUMN lease_until TEXT;
    `);
    const env = { ...writable, SNATCH_RUST_API_DATABASE_PATH: path };
    const migrationNames = () => db.prepare('SELECT name FROM schema_migrations ORDER BY name').all().map(row => row.name);

    assert.match(run(['migrate'], env, 1), /003_book_cleanup_lease[.]sql:.*duplicate column name: lease_until/);
    assert.deepEqual(migrationNames(), ['001_baseline.sql']);
    assert.throws(() => db.prepare('SELECT cover_key FROM ebooks'), /no such column/);
    assert.throws(() => db.prepare('SELECT lease_token FROM book_cleanup_jobs'), /no such column/);
    db.exec('ALTER TABLE book_cleanup_jobs DROP COLUMN lease_until');

    run(['migrate'], env, 0);
    run(['migrate'], env, 0);
    assert.deepEqual(migrationNames(), ['001_baseline.sql', '002_ebook_cover_key.sql', '003_book_cleanup_lease.sql']);
    assert.deepEqual(db.prepare('SELECT cover_key FROM ebooks').all(), []);
    const jobs = db.prepare('SELECT tenant_id, item_id, lease_token, lease_until FROM book_cleanup_jobs').all();
    assert.deepEqual(jobs.map(row => ({ ...row })), [
      { tenant_id: 'reader', item_id: 'legacy-book', lease_token: null, lease_until: null },
    ]);
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally {
    db.close();
  }
});
