import { execFile } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { Database } from '../../src/db.js';
import type { ClaimOutbound } from '../../src/outbound-worker.js';

type ClaimResponse = { tenantId: string; id: string; leaseToken: string; canSend: boolean };

export function createRustOutboundClaim(db: Database, runner: string): ClaimOutbound {
  const path = db.sqlite.location();
  if (!path) throw new Error('Rust outbound delivery requires a file-backed SQLite database');
  if (!isAbsolute(runner)) throw new Error('SNATCH_TEST_RUST_OUTBOUND_WORKER must be an absolute executable path');
  accessSync(runner, constants.X_OK);

  const request = (message: object) => new Promise<string>((resolve, reject) => {
    const fail = (error: Error) => reject(new Error('Rust outbound worker failed', { cause: error }));
    const child = execFile(runner, [path], { env: {}, timeout: 15_000 }, (error, stdout) => {
      if (error) fail(error);
      else resolve(stdout);
    });
    child.stdin!.on('error', fail);
    child.stdin!.end(JSON.stringify(message));
  });

  return async () => {
    const { rows: [due] } = await db.query(
      "SELECT 1 FROM outbound_deliveries WHERE status = 'pending' AND available_at <= now() " +
      'AND (lease_until IS NULL OR lease_until <= now()) LIMIT 1',
    );
    if (!due) return;

    const response = JSON.parse(await request({ op: 'claim' })) as ClaimResponse | null;
    if (!response) return;
    const { tenantId, id, leaseToken, canSend } = response;
    const lease = { tenantId, id, leaseToken };
    return {
      ...lease, canSend,
      finish: async delivered => { await request({ op: 'finish', lease, delivered }); },
    };
  };
}
