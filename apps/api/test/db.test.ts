import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Database, transaction } from '../src/db.js';

test('new databases and their WAL files are private to the owner', { skip: process.platform === 'win32' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'snatch-private-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'storage');
  const file = join(dir, 'snatch.db');
  const db = new Database(file);
  try {
    await db.query('CREATE TABLE entries (id INTEGER PRIMARY KEY)');
    assert.equal((await stat(dir)).mode & 0o777, 0o700);
    for (const path of [file, file + '-wal', file + '-shm']) {
      assert.equal((await stat(path)).mode & 0o777, 0o600, path);
    }
  } finally {
    await db.end();
  }
});

test('database links must resolve to an existing file', { skip: process.platform === 'win32' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'snatch-link-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'snatch.db');
  const link = join(dir, 'link.db');
  await symlink(file, link);
  assert.throws(() => new Database(link), { code: 'ENOENT' });
  await assert.rejects(stat(file), { code: 'ENOENT' });
  const db = new Database(file);
  try {
    await db.query('CREATE TABLE entries (id INTEGER PRIMARY KEY)');
    await db.query('INSERT INTO entries VALUES (1)');
  } finally {
    await db.end();
  }
  const reopened = new Database(link);
  try {
    assert.deepEqual((await reopened.query('SELECT * FROM entries')).rows, [{ id: 1 }]);
  } finally {
    await reopened.end();
  }
});

test('parent segments follow directory links when creating and reopening a database', { skip: process.platform === 'win32' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'snatch-parent-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'target', 'sub'), { recursive: true });
  await symlink('target/sub', join(dir, 'link'));
  const path = join(dir, 'link') + '/../snatch.db';
  for (const [file, id] of [[join(dir, 'snatch.db'), 1], [path, 2]] as const) {
    const db = new Database(file);
    try {
      await db.query('CREATE TABLE entries (id INTEGER PRIMARY KEY)');
      await db.query('INSERT INTO entries VALUES ($1)', [id]);
    } finally {
      await db.end();
    }
  }
  const reopened = new Database(path);
  try {
    assert.deepEqual((await reopened.query('SELECT * FROM entries')).rows, [{ id: 2 }]);
  } finally {
    await reopened.end();
  }
});

test('a failed reopen preserves the active writer lock across processes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'snatch-lock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'snatch.db');
  const db = new Database(path);
  const probe = () => execFileSync(process.execPath, ['-e', `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[1]);
    try {
      db.exec('BEGIN IMMEDIATE; ROLLBACK');
      process.stdout.write('available');
    } catch (error) {
      if (error.errcode !== 5) throw error;
      process.stdout.write('busy');
    }
    db.close();
  `, path], { encoding: 'utf8' });
  try {
    db.sqlite.exec('PRAGMA journal_mode = DELETE; BEGIN IMMEDIATE');
    assert.throws(() => new Database(path), /locked/);
    assert.equal(probe(), 'busy');
    db.sqlite.exec('ROLLBACK');
    assert.equal(probe(), 'available');
  } finally {
    await db.end();
  }
});

test('file databases enforce foreign keys and reopen with WAL and committed rows', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'snatch-db-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'snatch.db');
  const db = new Database(file);
  try {
    await db.query('CREATE TABLE parent (id INTEGER PRIMARY KEY)');
    await db.query('CREATE TABLE child (id INTEGER REFERENCES parent)');
    await db.query('INSERT INTO parent VALUES (1)');
  } finally {
    await db.end();
  }
  const reopened = new Database(file);
  t.after(() => reopened.end());
  assert.deepEqual((await reopened.query('PRAGMA journal_mode')).rows, [{ journal_mode: 'wal' }]);
  assert.deepEqual((await reopened.query('PRAGMA synchronous')).rows, [{ synchronous: 1 }]);
  assert.deepEqual((await reopened.query('PRAGMA busy_timeout')).rows, [{ timeout: 5000 }]);
  await reopened.query('INSERT INTO child VALUES (1)');
  await assert.rejects(reopened.query('INSERT INTO child VALUES (2)'), /FOREIGN KEY/);
});

test('a concurrent request cannot see or roll back other writes', async t => {
  const db = new Database(':memory:');
  t.after(() => db.end());
  await db.query('CREATE TABLE entries (id INTEGER PRIMARY KEY)');
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const failed = transaction(db, async client => {
    await client.query('INSERT INTO entries VALUES (1)');
    started.resolve();
    await resume.promise;
    throw new Error('cancel');
  });
  await started.promise;
  const read = db.query('SELECT * FROM entries');
  const write = db.query('INSERT INTO entries VALUES (2)');
  resume.resolve();
  await assert.rejects(failed, /cancel/);
  assert.deepEqual((await read).rows, []);
  await write;
  assert.deepEqual((await db.query('SELECT * FROM entries')).rows, [{ id: 2 }]);
});
