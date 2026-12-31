import { createHmac, randomUUID } from 'node:crypto';
import { postResource } from '@snatch/ingest';
import { transaction } from './db.js';
import type { Database } from './db.js';
import { openSecret } from './secrets.js';

const maxAttempts = 4;
const leaseSeconds = 90;

type DeliveryKey = {
  tenantId: string;
  id: string;
};

type Delivery = {
  event: string;
  body: string;
};

export type ClaimOutbound = () => Promise<(DeliveryKey & {
  leaseToken: string;
  canSend: boolean;
  finish: (delivered: boolean) => Promise<void>;
}) | undefined>;

export function signingContext(tenantId: string, targetId: string): string {
  return 'outbound:' + tenantId + ':' + targetId;
}

async function postDelivery(db: Database, { tenantId, id, leaseToken }: DeliveryKey & { leaseToken: string }): Promise<boolean> {
  const { rows: [target] } = await db.query<Delivery & { targetId: string; url: string; ciphertext: string }>(
    'SELECT t.id AS "targetId", t.url, t.signing_secret AS ciphertext, d.event, CAST(d.payload AS TEXT) AS body ' +
    'FROM outbound_deliveries d ' +
    'JOIN outbound_targets t ON t.tenant_id = d.tenant_id AND t.id = d.target_id ' +
    'WHERE d.tenant_id = $1 AND d.id = $2 AND d.lease_token = $3 AND d.lease_until > now() AND t.enabled',
    [tenantId, id, leaseToken],
  );
  if (!target) return false;
  try {
    const secret = openSecret(target.ciphertext, signingContext(tenantId, target.targetId));
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signed = [id, timestamp, target.event, target.body].join('.');
    const signature = createHmac('sha256', secret).update(signed).digest('hex');
    const { status } = await postResource(target.url, {
      policy: 'webhook',
      headers: {
        'Content-Type': 'application/json',
        'X-Snatch-Event': target.event,
        'X-Snatch-Delivery': id,
        'X-Snatch-Timestamp': timestamp,
        'X-Snatch-Signature': 'sha256=' + signature,
      },
      body: target.body,
      limit: 0,
    });
    return status >= 200 && status < 300;
  } catch {
    return false;
  }
}

async function claimNode(db: Database): ReturnType<ClaimOutbound> {
  const leaseToken = randomUUID();
  return transaction(db, async (client) => {
    const { rows: [candidate] } = await client.query<DeliveryKey & { attempts: number }>(
      'SELECT tenant_id AS "tenantId", id, attempts FROM outbound_deliveries ' +
      "WHERE status = 'pending' AND available_at <= now() AND (lease_until IS NULL OR lease_until <= now()) " +
      'ORDER BY available_at, tenant_id, id LIMIT 1');
    if (!candidate) return;
    const canSend = candidate.attempts < maxAttempts;
    const attempts = Math.min(candidate.attempts + 1, maxAttempts);
    await client.query(
      'UPDATE outbound_deliveries SET lease_token = $3, ' +
      "lease_until = strftime('%Y-%m-%dT%H:%M:%f000Z', 'now', $4 || ' seconds'), attempts = $5 " +
      'WHERE tenant_id = $1 AND id = $2',
      [candidate.tenantId, candidate.id, leaseToken, leaseSeconds, attempts]);
    const { tenantId, id } = candidate;
    return {
      tenantId, id, canSend, leaseToken,
      finish: async delivered => {
        const status = delivered ? 'delivered' : attempts >= maxAttempts ? 'failed' : 'pending';
        await db.query(
          'UPDATE outbound_deliveries SET status = $4, lease_token = NULL, lease_until = NULL, ' +
          "available_at = strftime('%Y-%m-%dT%H:%M:%f000Z', 'now', $5 || ' seconds') WHERE tenant_id = $1 AND id = $2 AND lease_token = $3",
          [tenantId, id, leaseToken, status, status === 'pending' ? 2 ** attempts : 0],
        );
      },
    };
  });
}

export async function deliverOne(db: Database, claim: ClaimOutbound = () => claimNode(db)): Promise<boolean> {
  const delivery = await claim();
  if (!delivery) return false;
  await delivery.finish(delivery.canSend && await postDelivery(db, delivery));
  return true;
}
