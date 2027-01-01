import { execFile } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { Database } from '../../src/db.js';
import { hasDueEbookJob, type EbookQueue } from '../../src/ebook-jobs.js';

export function createRustEbookQueue(db: Database, runner: string): EbookQueue {
  const path = db.sqlite.location();
  if (!path) throw new Error('Rust ebook jobs require a file-backed SQLite database');
  if (!isAbsolute(runner)) throw new Error('SNATCH_TEST_RUST_EBOOK_WORKER must be an absolute executable path');
  accessSync(runner, constants.X_OK);

  const request = (message: object) => new Promise<string>((resolve, reject) => {
    const fail = () => reject(new Error('Rust ebook worker failed'));
    const child = execFile(runner, [path], { env: {}, timeout: 15_000 }, (error, stdout) => {
      if (error) fail();
      else resolve(stdout);
    });
    child.stdin!.on('error', fail);
    child.stdin!.end(JSON.stringify(message));
  });

  return {
    claim: async () => await hasDueEbookJob(db) ? JSON.parse(await request({ op: 'claim' })) : null,
    finish: async ({ tenantId, itemId, token }, result) =>
      JSON.parse(await request({ op: 'finish', lease: { tenantId, itemId, token }, result })),
  };
}
