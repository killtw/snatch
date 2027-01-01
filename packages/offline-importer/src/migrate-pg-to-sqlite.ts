import { randomUUID } from 'node:crypto';
import { link, lstat, mkdtemp, open, readdir, readFile, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import pg from 'pg';

const columnsByTable = {
  tenants: 'tenant_id',
  users: 'id tenant_id email password_hash',
  tenant_members: 'tenant_id user_id',
  single_user_admin: 'singleton tenant_id user_id',
  sessions: 'token_hash tenant_id user_id expires_at',
  personal_access_tokens: 'tenant_id id name scope token_hash created_at',
  sources: 'tenant_id id kind address title auto_inbox title_is_custom fetch_full_content',
  rss_polls: 'tenant_id source_id available_at failures validator_url etag last_modified lease_token lease_until',
  inbound_email_aliases: 'tenant_id local_part',
  mailgun_deliveries: 'token_hash tenant_id expires_at',
  ai_configs: 'tenant_id base_url chat_model key_ciphertext auto_summarize auto_tag revision',
  outbound_targets: 'tenant_id id url signing_secret enabled events location source_type tag deleted_at',
  items: 'tenant_id id url title location is_read tags progress status html markdown created_at kind source_id external_id published_at full_html full_markdown full_content_status',
  ingestion_jobs: 'tenant_id item_id browser_only available_at attempts lease_token lease_until',
  ebooks: 'tenant_id item_id filename byte_length author page_count page cfi cover_type',
  ebook_jobs: 'tenant_id item_id available_at attempts lease_token lease_until',
  ai_item_results: 'tenant_id item_id summary suggested_tags',
  ai_refetch_results: 'tenant_id item_id summary suggested_tags',
  ai_jobs: 'tenant_id item_id kind automatic available_at attempts lease_token lease_until',
  outbound_deliveries: 'tenant_id id target_id event payload status attempts created_at available_at lease_token lease_until',
  book_cleanup_jobs: 'tenant_id item_id available_at',
};

type Table = keyof typeof columnsByTable;
type Row = Record<string, unknown>;
type Report = { table: Table; source: bigint; target: bigint }[];
type Snapshot = {
  count(table: Table): Promise<bigint>;
  rows(table: Table): AsyncIterable<Row>;
};
type WithSnapshot = (read: (source: Snapshot) => Promise<Report>) => Promise<Report>;

class MigrationError extends Error {}

const tables = Object.keys(columnsByTable) as Table[];
const arrays = new Set(['tags', 'suggested_tags', 'events']);

function sourceTable(table: Table) {
  return table === 'ai_jobs' ? "ai_jobs WHERE kind <> 'embedding'" : table;
}

function isTimestamp(column: string) {
  return column.endsWith('_at') || column === 'lease_until';
}

function pgProjection(column: string) {
  if (isTimestamp(column)) {
    // JavaScript Date loses PostgreSQL microseconds. Reject times outside the UTC format used by SQLite.
    return `CASE WHEN ${column} >= TIMESTAMPTZ '0001-01-01 00:00:00+00' AND ${column} < TIMESTAMPTZ '10000-01-01 00:00:00+00' ` +
      `THEN to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') ELSE ${column}::text END AS ${column}`;
  }
  // Let PostgreSQL serialize JSON to avoid rounding JSONB numbers in JavaScript.
  if (column === 'payload') return 'payload::text AS payload';
  if (arrays.has(column)) return `array_to_json(${column})::text AS ${column}`;
  return column;
}

function postgresSnapshot(connectionString: string): WithSnapshot {
  return async (read) => {
    const client = new pg.Client({ connectionString, connectionTimeoutMillis: 10_000 });
    // A disconnected client rejects subsequent queries, even between cursor fetches.
    client.on('error', () => {});
    try {
      await client.connect();
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await client.query("SET LOCAL TIME ZONE 'UTC'");
      await client.query('SET LOCAL row_security = off');
      const { rowCount } = await client.query(
        "SELECT 1 FROM schema_migrations WHERE name = '013_ai_full_content.sql'",
      );
      if (rowCount !== 1) throw new MigrationError('PostgreSQL must be migrated through 013_ai_full_content.');

      const report = await read({
        async count(table) {
          const { rows } = await client.query<{ count: string }>(`SELECT count(*)::text AS count FROM ${sourceTable(table)}`);
          return BigInt(rows[0]!.count);
        },
        async *rows(table) {
          const columns = columnsByTable[table].split(' ').map(pgProjection).join(', ');
          await client.query(`DECLARE migration_rows NO SCROLL CURSOR FOR SELECT ${columns} FROM ${sourceTable(table)}`);
          for (;;) {
            const { rows } = await client.query<Row>('FETCH FORWARD 100 FROM migration_rows');
            yield* rows;
            if (rows.length < 100) break;
          }
          await client.query('CLOSE migration_rows');
        },
      });
      await client.query('COMMIT');
      return report;
    } finally {
      await client.end();
    }
  };
}

function sqliteValue(column: string, value: unknown): SQLInputValue {
  if (value === null) return null;
  if (isTimestamp(column)) {
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(value)) return value;
    throw new MigrationError('Unsupported PostgreSQL timestamp.');
  }
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return Number(value);
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  throw new MigrationError('Unsupported PostgreSQL value.');
}

async function migrate(sqlite: DatabaseSync) {
  const directory = new URL('../../sqlite-migrations/migrations/', import.meta.url);
  const names = (await readdir(directory)).filter(name => /^\d+_\w+\.sql$/.test(name)).sort();
  const scripts = await Promise.all(names.map(name => readFile(new URL(name, directory), 'utf8')));
  sqlite.exec('BEGIN IMMEDIATE');
  sqlite.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY NOT NULL)');
  const record = sqlite.prepare('INSERT INTO schema_migrations (name) VALUES (?)');
  for (const [i, name] of names.entries()) {
    sqlite.exec(scripts[i]!);
    record.run(name);
  }
  sqlite.exec('COMMIT');
}

async function copySnapshot(sqlite: DatabaseSync, source: Snapshot): Promise<Report> {
  sqlite.exec('BEGIN IMMEDIATE');
  try {
    // Keep validation triggers active, but do not enqueue work for imported items.
    const triggers = sqlite.prepare(
      "SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND name IN ('schedule_item_ai_on_insert', 'outbound_on_item_insert')",
    ).all();
    for (const { name } of triggers) sqlite.exec(`DROP TRIGGER "${String(name).replaceAll('"', '""')}"`);

    const expectedCounts = new Map<Table, bigint>();
    for (const table of tables) {
      const columns = columnsByTable[table].split(' ');
      try {
        expectedCounts.set(table, await source.count(table));
        const insert = sqlite.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
        for await (const row of source.rows(table)) insert.run(...columns.map(column => sqliteValue(column, row[column])));
      } catch (error) {
        if (error instanceof MigrationError) {
          throw new MigrationError(`Could not copy ${table}. ${error.message}`);
        }
        throw new MigrationError(`Could not copy ${table}. Check the source schema, data and target disk.`);
      }
    }
    for (const { sql } of triggers) sqlite.exec(String(sql));
    const report: Report = [];
    for (const [table, source] of expectedCounts) {
      const count = sqlite.prepare(`SELECT count(*) AS count FROM ${table}`);
      count.setReadBigInts(true);
      const target = count.get()?.count;
      if (target !== source) throw new MigrationError(`Row count mismatch for ${table}.`);
      report.push({ table, source, target });
    }
    if (sqlite.prepare('PRAGMA foreign_key_check').get()) throw new MigrationError('SQLite foreign-key check failed.');
    const integrity = sqlite.prepare('PRAGMA integrity_check').all();
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok') {
      throw new MigrationError('SQLite integrity check failed.');
    }
    sqlite.exec('COMMIT');
    return report;
  } catch (error) {
    if (sqlite.isTransaction) sqlite.exec('ROLLBACK');
    throw error;
  }
}

async function requireFreshTarget(path: string) {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    try {
      await lstat(path + suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    throw new MigrationError('TARGET_DATABASE_PATH or a SQLite sidecar already exists.');
  }
}

export async function migrateToSqlite(targetPath: string, withSnapshot: WithSnapshot): Promise<Report> {
  if (!isAbsolute(targetPath)) throw new MigrationError('TARGET_DATABASE_PATH must be an absolute filename.');
  await requireFreshTarget(targetPath);
  const staging = await mkdtemp(join(dirname(targetPath), '.snatch-migrate-'));
  const temporaryPath = join(staging, 'snatch.db');
  try {
    await (await open(temporaryPath, 'wx', 0o600)).close();
    const sqlite = new DatabaseSync(temporaryPath);
    let report: Report;
    try {
      sqlite.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON');
      sqlite.function('random_uuid', () => randomUUID());
      await migrate(sqlite);
      report = await withSnapshot(source => copySnapshot(sqlite, source));
    } finally {
      sqlite.close();
    }
    await requireFreshTarget(targetPath);
    // Publishing a closed rollback-journal database needs only one exclusive link.
    await link(temporaryPath, targetPath);
    return report;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const connectionString = process.env.SOURCE_DATABASE_URL;
    if (!connectionString || !/^postgres(?:ql)?:\/\//.test(connectionString)) {
      throw new MigrationError('Set SOURCE_DATABASE_URL to a PostgreSQL connection URL.');
    }
    const report = await migrateToSqlite(process.env.TARGET_DATABASE_PATH ?? '', postgresSnapshot(connectionString));
    console.log('table\tsource\ttarget');
    for (const { table, source, target } of report) console.log(`${table}\t${source}\t${target}`);
    console.log('SQLite foreign-key and integrity checks passed.');
  } catch (error) {
    console.error(error instanceof MigrationError ? error.message : 'Migration failed. Check the PostgreSQL connection and target directory.');
    process.exitCode = 1;
  }
}
