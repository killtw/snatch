import { execFile } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { Database } from './db.js';

export type FetchResult = { status: 'ready' | 'blocked'; title: string; html: string; markdown: string };
export type ClaimIngestion = (leaseMs: number) => Promise<{
  url: string;
  browserOnly: boolean;
  shouldFetch: boolean;
  finish: (result: FetchResult | undefined) => Promise<void>;
} | undefined>;

type ClaimResponse = { shouldFetch: boolean; job: { url: string; browserOnly: boolean } };

export function createRustIngestionClaim(db: Database, runner: string): ClaimIngestion {
  const path = db.sqlite.location();
  if (!path) throw new Error('Rust ingestion requires a file-backed SQLite database');
  if (!isAbsolute(runner)) throw new Error('SNATCH_RUST_INGESTION_WORKER must be an absolute executable path');
  accessSync(runner, constants.X_OK);

  const request = (message: object) => new Promise<string>((resolve, reject) => {
    const fail = (error: Error) => reject(new Error('Rust ingestion worker failed', { cause: error }));
    const child = execFile(runner, [path], { env: {}, timeout: 15_000 }, (error, stdout) => {
      if (error) fail(error);
      else resolve(stdout);
    });
    child.stdin!.on('error', fail);
    child.stdin!.end(JSON.stringify(message));
  });

  return async leaseMs => {
    const { rows: [due] } = await db.query(
      'SELECT 1 FROM ingestion_jobs WHERE available_at <= now() AND (lease_until IS NULL OR lease_until <= now()) LIMIT 1',
    );
    if (!due) return;

    const response = JSON.parse(await request({ op: 'claim', lease_ms: leaseMs })) as ClaimResponse | null;
    if (!response) return;
    const { job, shouldFetch } = response;
    return {
      url: job.url,
      browserOnly: job.browserOnly,
      shouldFetch,
      finish: async result => { await request({ op: 'finish', job, result: result ?? null }); },
    };
  };
}
