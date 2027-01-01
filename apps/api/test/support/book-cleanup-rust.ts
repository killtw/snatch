import { execFile } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { Database } from '../../src/db.js';
import { hasDueBookCleanup, type BookCleanupQueue } from '../../src/book-cleanup-jobs.js';

export function createRustBookCleanupQueue(db: Database, runner: string): BookCleanupQueue {
  const path = db.sqlite.location();
  if (!path) throw new Error('Rust book cleanup requires a file-backed SQLite database');
  if (!isAbsolute(runner)) throw new Error('SNATCH_TEST_RUST_BOOK_CLEANUP_WORKER must be an absolute executable path');
  accessSync(runner, constants.X_OK);

  const request = (message: object) => new Promise<string>((resolve, reject) => {
    const fail = () => reject(new Error('Rust book cleanup worker failed'));
    const child = execFile(runner, [path], { env: {}, timeout: 15_000 }, (error, stdout) => {
      if (error) fail();
      else resolve(stdout);
    });
    child.stdin!.on('error', fail);
    child.stdin!.end(JSON.stringify(message));
  });

  return {
    claim: async () => await hasDueBookCleanup(db) ? JSON.parse(await request({ op: 'claim' })) : null,
    finish: async (lease, removed) => JSON.parse(await request({ op: 'finish', lease, removed })),
  };
}
