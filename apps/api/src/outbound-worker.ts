import { createHmac, randomUUID } from 'node:crypto';
import { postResource } from '@snatch/ingest';
import type { Pool } from 'pg';
import { openSecret } from './secrets.js';

const maxAttempts = 4;
const leaseSeconds = 90;

type Delivery = {
  tenantId: string;
  id: string;
  event: string;
  body: string;
  attempts: number;
  canSend: boolean;
};

export function signingContext(tenantId: string, targetId: string): string {
  return 'outbound:' + tenantId + ':' + targetId;
}

async function postDelivery(db: Pool, delivery: Delivery, leaseToken: string): Promise<boolean> {
  const { rows: [target] } = await db.query<{ id: string; url: string; ciphertext: string }>(
    'SELECT t.id, t.url, t.signing_secret AS ciphertext FROM outbound_deliveries d ' +
    'JOIN outbound_targets t ON t.tenant_id = d.tenant_id AND t.id = d.target_id ' +
    'WHERE d.tenant_id = $1 AND d.id = $2 AND d.lease_token = $3 AND d.lease_until > now() AND t.enabled',
    [delivery.tenantId, delivery.id, leaseToken],
  );
  if (!target) return false;
  try {
    const secret = openSecret(target.ciphertext, signingContext(delivery.tenantId, target.id));
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signed = [delivery.id, timestamp, delivery.event, delivery.body].join('.');
    const signature = createHmac('sha256', secret).update(signed).digest('hex');
    const { status } = await postResource(target.url, {
      policy: 'webhook',
      headers: {
        'Content-Type': 'application/json',
        'X-Snatch-Event': delivery.event,
        'X-Snatch-Delivery': delivery.id,
        'X-Snatch-Timestamp': timestamp,
        'X-Snatch-Signature': 'sha256=' + signature,
      },
      body: delivery.body,
      limit: 0,
    });
    return status >= 200 && status < 300;
  } catch {
    return false;
  }
}

export async function deliverOne(db: Pool): Promise<boolean> {
  const leaseToken = randomUUID();
  const { rows: [delivery] } = await db.query<Delivery>(
    'WITH candidate AS (SELECT tenant_id, id, attempts FROM outbound_deliveries ' +
    "WHERE status = 'pending' AND available_at <= now() AND (lease_until IS NULL OR lease_until <= now()) " +
    'ORDER BY available_at, tenant_id, id LIMIT 1 FOR UPDATE SKIP LOCKED) ' +
    'UPDATE outbound_deliveries d SET lease_token = $1, ' +
    "lease_until = now() + $2 * interval '1 second', attempts = LEAST(c.attempts + 1, $3) " +
    'FROM candidate c WHERE d.tenant_id = c.tenant_id AND d.id = c.id ' +
    'RETURNING d.tenant_id AS "tenantId", d.id, d.event, d.payload::text AS body, d.attempts, c.attempts < $3 AS "canSend"',
    [leaseToken, leaseSeconds, maxAttempts],
  );
  if (!delivery) return false;

  const delivered = delivery.canSend && await postDelivery(db, delivery, leaseToken);
  const status = delivered ? 'delivered' : delivery.attempts >= maxAttempts ? 'failed' : 'pending';
  await db.query(
    'UPDATE outbound_deliveries SET status = $4, lease_token = NULL, lease_until = NULL, ' +
    "available_at = now() + $5 * interval '1 second' WHERE tenant_id = $1 AND id = $2 AND lease_token = $3",
    [delivery.tenantId, delivery.id, leaseToken, status, status === 'pending' ? 2 ** delivery.attempts : 0],
  );
  return true;
}
