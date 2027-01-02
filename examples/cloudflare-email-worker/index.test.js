import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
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

test('uses a Worker compatibility date that supports redirect errors', () => {
  const config = readFileSync(new URL('./wrangler.toml', import.meta.url), 'utf8');
  const date = config.match(/^compatibility_date\s*=\s*"(\d{4}-\d{2}-\d{2})"/m)?.[1];
  assert.ok(date >= '2026-12-22');
});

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

test('rejects permanent HTTP failures and throws for other failures, logging only status', async (t) => {
  let status;
  const log = t.mock.method(console, 'error', () => {});
  t.mock.method(globalThis, 'fetch', async () => new Response('Private email body fixture', {
    status,
    statusText: 'Private recipient fixture',
  }));
  for (status of [400, 404, 413]) {
    const rejected = message();
    await worker.email(rejected, env);
    assert.equal(rejected.rejected, 'Snatch could not accept this email');
  }
  status = 503;
  const unavailable = message();
  await assert.rejects(worker.email(unavailable, env), { message: 'Snatch email delivery failed' });
  assert.equal(unavailable.rejected, undefined);
  assert.deepEqual(log.mock.calls.map(({ arguments: args }) => args), [400, 404, 413, 503].map(
    (code) => ['Snatch email webhook returned HTTP status', code],
  ));
});

test('throws a generic delivery error and safely logs synchronous and asynchronous fetch failures', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const syncError = new TypeError('Private email body fixture');
  syncError.name = 'Private recipient fixture';
  const asyncError = new Error('Private attachment fixture');
  asyncError.name = 'Private webhook header fixture';
  let fetch = () => { throw syncError; };
  t.mock.method(globalThis, 'fetch', () => fetch());

  const synchronous = message();
  await assert.rejects(worker.email(synchronous, env), { message: 'Snatch email delivery failed' });
  assert.equal(synchronous.rejected, undefined);

  fetch = async () => { throw asyncError; };
  const asynchronous = message();
  await assert.rejects(worker.email(asynchronous, env), { message: 'Snatch email delivery failed' });
  assert.equal(asynchronous.rejected, undefined);

  assert.deepEqual(log.mock.calls.map(({ arguments: args }) => args), [
    ['Snatch email webhook fetch failed', 'TypeError'],
    ['Snatch email webhook fetch failed', 'Error'],
  ]);
});
