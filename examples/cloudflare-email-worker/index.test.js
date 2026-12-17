import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import worker from './index.js';

const env = {
  SNATCH_WEBHOOK_URL: 'https://reader.example.com/api/webhooks/email/cloudflare',
  CLOUDFLARE_EMAIL_WEBHOOK_SECRET: randomBytes(20).toString('hex'),
};
const recipient = 'snatch-0123456789abcdef0123456789abcdef0123@inbound.example.com';
const mime = [
  'From: Newsletter <updates@example.com>',
  'To: unrelated@example.com',
  'Message-ID: <newsletter@example.com>',
  'Subject: =?UTF-8?Q?Confirm_=E2=9C=93?=',
  'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="edition"',
  '',
  '--edition',
  'Content-Type: text/html; charset=UTF-8',
  'Content-Transfer-Encoding: quoted-printable',
  '',
  '<a href=3D"https://example.com/confirm">Confirm</a>',
  '--edition',
  'Content-Type: application/octet-stream',
  'Content-Disposition: attachment; filename="document.txt"',
  '',
  'synthetic attachment content',
  '--edition--',
].join('\r\n');

function message(body = mime, rawSize = Buffer.byteLength(body)) {
  const state = { rejected: undefined };
  return Object.assign(state, {
    from: 'bounce@example.com',
    to: recipient,
    rawSize,
    raw: new Blob([body]).stream(),
    setReject(reason) { state.rejected = reason; },
  });
}

test('forwards the SMTP recipient and decoded body without attachments', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response());
  const email = message();
  await worker.email(email, env);
  assert.equal(email.rejected, undefined);
  assert.equal(fetch.mock.callCount(), 1);
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url.href, env.SNATCH_WEBHOOK_URL);
  assert.equal(options.method, 'POST');
  assert.equal(options.redirect, 'error');
  assert.ok(options.headers['X-Webhook-Secret'] === env.CLOUDFLARE_EMAIL_WEBHOOK_SECRET);
  const body = JSON.parse(options.body);
  assert.equal(body.recipient, recipient);
  assert.equal(body.sender, 'updates@example.com');
  assert.equal(body.subject, 'Confirm \u2713');
  assert.equal(body.messageId, '<newsletter@example.com>');
  assert.equal(body.html.trim(), '<a href="https://example.com/confirm">Confirm</a>');
  assert.doesNotMatch(options.body, /unrelated@example\.com|synthetic attachment content/);
});

test('rejects oversized raw mail and JSON before sending a request', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch');
  const raw = 'x'.repeat(1_250_001);
  const escaped = 'Content-Type: text/plain; charset=UTF-8\r\n\r\n' + '\\'.repeat(700_000);
  for (const email of [message(raw), message(raw, 1), message(escaped)]) {
    await worker.email(email, env);
    assert.match(email.rejected, /size limit/);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('rejects an unknown alias and signals a temporary HTTP failure', async (t) => {
  let status = 404;
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status }));
  const unknown = message();
  await worker.email(unknown, env);
  assert.match(unknown.rejected, /could not accept/);
  status = 503;
  const unavailable = message();
  await assert.rejects(worker.email(unavailable, env), /delivery failed/);
  assert.equal(unavailable.rejected, undefined);
});
