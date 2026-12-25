import { readdir, readFile } from 'node:fs/promises';
import type { Pool, PoolClient } from 'pg';

export async function transaction<T>(db: Pool, run: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

export async function migrate(db: Pool): Promise<void> {
  const directory = new URL('../migrations/', import.meta.url);
  const names = (await readdir(directory)).filter((name) => /^\d+_\w+\.sql$/.test(name)).sort();
  await transaction(db, async (client) => {
    // Extensions are shared by every schema, even with CREATE EXTENSION IF NOT EXISTS.
    await client.query(
      "SELECT pg_advisory_xact_lock(270108806) WHERE (SELECT count(*) FROM pg_extension WHERE extname IN ('pg_trgm', 'vector')) < 2",
    );
    await client.query('SELECT pg_advisory_xact_lock(270108806, hashtext(current_schema()))');
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)');
    const { rows } = await client.query<{ name: string }>('SELECT name FROM schema_migrations');
    const applied = new Set(rows.map(({ name }) => name));
    for (const name of names) {
      if (applied.has(name)) continue;
      await client.query(await readFile(new URL(name, directory), 'utf8'));
      await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
    }
  });
}
