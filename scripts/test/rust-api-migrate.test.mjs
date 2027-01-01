import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { accessSync, constants } from 'node:fs';
import { mkdir, mkdtemp, readFile, readlink, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

assert.ok(process.env.SNATCH_RUST_API_BINARY, 'Set SNATCH_RUST_API_BINARY to the built Rust API');
const rustBinary = resolve(process.env.SNATCH_RUST_API_BINARY);
accessSync(rustBinary, constants.X_OK);

const writable = { SNATCH_RUST_API_DATABASE_WRITE: 'true' };
const loopback = { SNATCH_RUST_API_HOST: '127.0.0.1', SNATCH_RUST_API_PORT: '0' };

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'snatch-rust-migrate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'reader');
  const storage = join(dir, 'storage');
  await mkdir(root);
  await mkdir(storage);
  await writeFile(join(root, 'index.html'), '<!doctype html><title>Snatch</title>');
  return { dir, root, storage };
}

function run(args, cwd, env, status) {
  const result = spawnSync(rustBinary, args, { cwd, env, encoding: 'utf8', timeout: 5_000, killSignal: 'SIGKILL' });
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr);
  return result.stderr;
}

test('Rust migrate creates a private database outside the checkout and the API opens it', { timeout: 30_000 }, async (t) => {
  const { dir, root, storage } = await fixture(t);
  const path = join(storage, 'reader.db');
  const env = { SNATCH_RUST_API_DATABASE_PATH: path, SNATCH_WEB_ROOT: root };
  for (const settings of [env, writable, { ...env, ...writable, SNATCH_RUST_API_DATABASE_PATH: 'relative.db' }]) {
    run(['migrate'], dir, settings, 1);
  }
  for (const settings of [env, { ...env, ...writable }]) {
    run([], dir, { ...loopback, ...settings }, 1);
  }
  assert.deepEqual((await readdir(dir)).sort(), ['reader', 'storage']);
  assert.deepEqual(await readdir(storage), []);

  const migrateEnv = { ...env, ...writable, SNATCH_RUST_API_PORT: 'invalid' };
  run(['migrate'], dir, migrateEnv, 0);
  run(['migrate'], dir, migrateEnv, 0);
  assert.deepEqual(await readdir(storage), ['reader.db']);
  assert.equal((await stat(path)).mode & 0o777, 0o600);

  const child = spawn(rustBinary, [], { cwd: dir, env: { ...loopback, ...env }, stdio: ['ignore', 'pipe', 'inherit'] });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  try {
    const [line] = await Promise.race([
      once(lines, 'line', { signal: AbortSignal.timeout(5_000) }),
      closed.then(([code, signal]) => { throw new Error('Rust API exited before startup: ' + (code ?? signal)); }),
    ]);
    const address = new URL(line.split(' ').at(-1));
    assert.equal(address.hostname, '127.0.0.1');
    assert.ok(Number(address.port) > 0);
    const response = await fetch(new URL('/api/health', address), { signal: AbortSignal.timeout(5_000), redirect: 'error' });
    assert.equal(response.status, 200);
    await response.body.cancel();
  } finally {
    lines.close();
    child.kill('SIGKILL');
    await closed;
  }
});

test('Rust migrate protects the Reader root and refuses to replace symlinks or non-SQLite files', { timeout: 30_000 }, async (t) => {
  const { root, storage } = await fixture(t);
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
    run(['migrate'], storage, { ...writable, SNATCH_WEB_ROOT: root, SNATCH_RUST_API_DATABASE_PATH: path }, 1);
  }
  await assert.rejects(stat(join(root, 'hidden.db')), { code: 'ENOENT' });
  await assert.rejects(stat(absent), { code: 'ENOENT' });
  await assert.rejects(stat(orphan), { code: 'ENOENT' });
  assert.equal(await readlink(link), absent);
  assert.equal(await readFile(orphan + '-wal', 'utf8'), 'fixture sidecar');
  assert.equal(await readFile(other, 'utf8'), 'fixture bytes');
});

test('Rust migrate upgrades the shared baseline and rolls back all pending SQL on failure', { timeout: 15_000 }, async (t) => {
  const { dir, root, storage } = await fixture(t);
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
    const env = { ...writable, SNATCH_WEB_ROOT: root, SNATCH_RUST_API_DATABASE_PATH: path };
    const migrationNames = () => db.prepare('SELECT name FROM schema_migrations ORDER BY name').all().map(row => row.name);

    assert.match(run(['migrate'], dir, env, 1), /003_book_cleanup_lease[.]sql:.*duplicate column name: lease_until/);
    assert.deepEqual(migrationNames(), ['001_baseline.sql']);
    assert.throws(() => db.prepare('SELECT cover_key FROM ebooks'), /no such column/);
    assert.throws(() => db.prepare('SELECT lease_token FROM book_cleanup_jobs'), /no such column/);
    db.exec('ALTER TABLE book_cleanup_jobs DROP COLUMN lease_until');

    run(['migrate'], dir, env, 0);
    run(['migrate'], dir, env, 0);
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
