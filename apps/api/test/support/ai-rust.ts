import { execFile } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { isAbsolute } from 'node:path';
import { hasDueAiJob, type AiJobQueue } from '../../src/ai-jobs.js';
import type { Database } from '../../src/db.js';

export function createRustAiQueue(db: Database, runner: string): AiJobQueue {
  const path = db.sqlite.location();
  if (!path) throw new Error('Rust AI jobs require a file-backed SQLite database');
  if (!isAbsolute(runner)) throw new Error('SNATCH_TEST_RUST_AI_WORKER must be an absolute executable path');
  accessSync(runner, constants.X_OK);

  const request = (message: object) => new Promise<string>((resolve, reject) => {
    const fail = () => reject(new Error('Rust AI worker failed'));
    const child = execFile(runner, [path], { env: {}, timeout: 15_000 }, (error, stdout) => {
      if (error) fail();
      else resolve(stdout);
    });
    child.stdin!.on('error', fail);
    child.stdin!.end(JSON.stringify(message));
  });

  return {
    claim: async () => await hasDueAiJob(db) ? JSON.parse(await request({ op: 'claim' })) : null,
    complete: async (lease, revision, result) => JSON.parse(await request({ op: 'complete', lease, revision, result })),
    discard: async (lease, disposition) => { await request({ op: 'discard', lease, disposition }); },
  };
}
