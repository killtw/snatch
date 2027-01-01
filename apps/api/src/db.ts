import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync, realpathSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const flags = new Set(['singleton', 'is_read', 'browser_only', 'auto_inbox', 'title_is_custom',
  'fetch_full_content', 'auto_summarize', 'auto_tag', 'automatic', 'enabled']);
const json = new Set(['tags', 'suggested_tags', 'events', 'payload']);

function encode(value: unknown): SQLInputValue {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString().replace('Z', '000Z');
  if (typeof value === 'boolean') return Number(value);
  if (typeof value === 'object' && !(value instanceof Uint8Array)) return JSON.stringify(value);
  return value as SQLInputValue;
}

function decode(column: string, value: unknown) {
  if (value == null) return null;
  if (flags.has(column)) return Boolean(value);
  if (typeof value === 'string') {
    if (json.has(column)) return JSON.parse(value);
    if (column.endsWith('_at') || column === 'lease_until') return new Date(value);
  }
  return value;
}

export class Database {
  readonly sqlite: DatabaseSync;
  private tail = Promise.resolve();
  private readonly owner = new AsyncLocalStorage<{ active: boolean }>();

  constructor(path = process.env.DATABASE_PATH || join(process.env.STORAGE_DIR || '/data', 'snatch.db')) {
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      // Closing a separate descriptor for an existing file releases SQLite's POSIX locks.
      try {
        closeSync(openSync(path, 'wx', 0o600));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      path = realpathSync.native(path);
    }
    this.sqlite = new DatabaseSync(path);
    try {
      this.sqlite.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL');
    } catch (error) {
      this.sqlite.close();
      throw error;
    }
    this.sqlite.function('lower', { deterministic: true }, value => value === null ? null : String(value).toLowerCase().replaceAll('ς', 'σ'));
    this.sqlite.function('now', () => new Date().toISOString().replace('Z', '000Z'));
    this.sqlite.function('random_uuid', () => randomUUID());
  }

  private enqueue<T>(run: () => T | Promise<T>): Promise<T> {
    const result = this.tail.then(run);
    this.tail = result.then(() => {}, () => {});
    return result;
  }

  async query<T = Record<string, any>>(sql: string, values: readonly unknown[] = []) {
    const execute = () => {
      const statement = this.sqlite.prepare(sql);
      const params = Object.fromEntries(values.map((value, i) => ['$' + (i + 1), encode(value)]));
      const columns = statement.columns();
      if (!columns.length) return { rows: [] as T[], rowCount: Number(statement.run(params).changes) };
      const rows = statement.all(params).map(row => {
        const result: Record<string, unknown> = {};
        for (const { name, column } of columns) result[name] = decode(column ?? name, row[name]);
        return result as T;
      });
      return { rows, rowCount: rows.length };
    };
    return this.owner.getStore()?.active ? execute() : this.enqueue(execute);
  }

  transaction<T>(run: (client: Database) => Promise<T>): Promise<T> {
    if (this.owner.getStore()?.active) throw new Error('Nested transaction');
    return this.enqueue(async () => {
      this.sqlite.exec('BEGIN IMMEDIATE');
      const scope = { active: true };
      try {
        const result = await this.owner.run(scope, run, this);
        this.sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        if (this.sqlite.isTransaction) this.sqlite.exec('ROLLBACK');
        throw error;
      } finally {
        scope.active = false;
      }
    });
  }

  migrateWithRust(runner: string, files: readonly string[]) {
    if (this.owner.getStore()?.active) throw new Error('Nested transaction');
    return this.enqueue(async () => {
      const path = this.sqlite.location();
      if (!path) throw new Error('Rust migrations require a file-backed SQLite database');
      try {
        await execFileAsync(runner, [path, ...files], { env: {} });
      } catch (error) {
        const failure = error as NodeJS.ErrnoException & { stderr?: string };
        throw new Error('Rust SQLite migration failed: ' + (failure.stderr?.trim() || failure.code || failure.message), { cause: error });
      }
    });
  }

  end() {
    return this.enqueue(() => this.sqlite.close());
  }
}

export function transaction<T>(db: Database, run: (client: Database) => Promise<T>) {
  return db.transaction(run);
}

export async function migrate(db: Database, rustRunner?: string) {
  const directory = new URL('../../../packages/sqlite-migrations/migrations/', import.meta.url);
  const names = (await readdir(directory)).filter(name => /^\d+_\w+\.sql$/.test(name)).sort();
  const files = names.map(name => fileURLToPath(new URL(name, directory)));
  if (rustRunner) return db.migrateWithRust(rustRunner, files);
  const scripts = await Promise.all(files.map(file => readFile(file, 'utf8')));
  await transaction(db, async client => {
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY NOT NULL)');
    const { rows } = await client.query<{ name: string }>('SELECT name FROM schema_migrations');
    const applied = new Set(rows.map(({ name }) => name));
    for (const [i, name] of names.entries()) {
      if (applied.has(name)) continue;
      client.sqlite.exec(scripts[i]!);
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
    }
  });
}
