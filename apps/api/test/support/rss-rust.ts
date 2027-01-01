import { execFile } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { Database } from '../../src/db.js';
import type { ClaimRssPoll, Poll, PollKey } from '../../src/feeds.js';

type ClaimResponse = Omit<Poll, keyof PollKey> & { token: string };

export function createRustRssClaim(db: Database, runner: string): ClaimRssPoll {
  const path = db.sqlite.location();
  if (!path) throw new Error('Rust RSS polling requires a file-backed SQLite database');
  if (!isAbsolute(runner)) throw new Error('SNATCH_TEST_RUST_RSS_WORKER must be an absolute executable path');
  accessSync(runner, constants.X_OK);

  const request = (message: object) => new Promise<string>((resolve, reject) => {
    const fail = (error: Error) => reject(new Error('Rust RSS worker failed', { cause: error }));
    const child = execFile(runner, [path], { env: {}, timeout: 15_000 }, (error, stdout) => {
      if (error) fail(error);
      else resolve(stdout);
    });
    child.stdin!.on('error', fail);
    child.stdin!.end(JSON.stringify(message));
  });

  return async key => {
    const response = JSON.parse(await request({ op: 'claim', key })) as ClaimResponse | null;
    if (!response) return;
    const { token, ...poll } = response;
    return {
      ...key, ...poll,
      finish: async result => { await request({ op: 'finish', key, token, result: result ?? null }); },
    };
  };
}
