import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { createApp } from '../src/app.js';
import { migrate } from '../src/db.js';
import type { Source } from '../src/feeds.js';
import type { Item } from '../src/items.js';

const connectionString = process.env.TEST_DATABASE_URL;
const authConfig = { singleUser: false, autoLogin: false, allowSignup: true };

test('PostgreSQL inbound email API', { timeout: 15_000, skip: !connectionString }, async (t) => {
  const control = new pg.Pool({ connectionString });
  const schema = 'snatch_email_test_' + randomUUID().replaceAll('-', '');
  const db = new pg.Pool({ connectionString, options: '-c search_path=' + schema + ',public' });
  t.after(async () => {
    await db.end();
    try {
      await control.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally {
      await control.end();
    }
  });
  await control.query('CREATE SCHEMA ' + schema);
  await migrate(db);

  const cloudflareSecret = randomBytes(32).toString('hex');
  const mailgunKey = randomBytes(32).toString('hex');
  process.env.INBOUND_EMAIL_DOMAIN = 'Inbound.Example.com';
  process.env.CLOUDFLARE_EMAIL_WEBHOOK_SECRET = cloudflareSecret;
  process.env.MAILGUN_SIGNING_KEY = mailgunKey;
  const app = createApp(db, authConfig);

  async function register(email: string): Promise<string> {
    const response = await app.request('/api/auth/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: randomBytes(20).toString('hex') }),
    });
    assert.equal(response.status, 201);
    const cookie = response.headers.get('Set-Cookie')?.split(';')[0];
    assert.ok(cookie);
    return cookie;
  }

  async function alias(cookie: string, regenerate = false): Promise<string> {
    const response = await app.request('/api/email/alias' + (regenerate ? '/regenerate' : ''), {
      method: regenerate ? 'POST' : 'GET', headers: { Cookie: cookie },
    });
    assert.equal(response.status, 200);
    const { address } = await response.json() as { address: string };
    assert.match(address, /^snatch-[0-9a-f]+@inbound\.example\.com$/);
    return address;
  }

  async function items(cookie: string, location = 'feed'): Promise<Item[]> {
    const response = await app.request('/api/items?location=' + location, { headers: { Cookie: cookie } });
    assert.equal(response.status, 200);
    return response.json() as Promise<Item[]>;
  }

  function cloudflare(email: object, secret = cloudflareSecret) {
    return app.request('/api/webhooks/email/cloudflare', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': secret },
      body: JSON.stringify(email),
    });
  }

  function signedMailgunFields(overrides: Record<string, string> = {}) {
    const timestamp = overrides.timestamp ?? String(Math.floor(Date.now() / 1000));
    const token = overrides.token ?? randomBytes(25).toString('hex');
    const signature = createHmac('sha256', mailgunKey).update(timestamp + token).digest('hex');
    return { timestamp, token, signature, ...overrides };
  }

  function mailgun(body: Record<string, string> | FormData) {
    return app.request('/api/webhooks/email/mailgun', {
      method: 'POST',
      body: body instanceof FormData ? body : new URLSearchParams(body),
    });
  }

  const a = await register('first@example.com');
  const b = await register('second@example.com');
  const original = await alias(a);
  const other = await alias(b);
  let current = original;
  const newsletter = {
    sender: ' Updates@Example.COM ', subject: 'Verify your subscription', messageId: '<edition@id.example.com>',
    html: '<table><tr><td><a href="https://example.com/confirm?code=1">Confirm</a>' +
      '<img src="https://example.com/logo.png" onerror="alert(1)"></td></tr></table>' +
      '<a href="javascript:alert(1)">Unsafe link</a><script>unsafe script</script>',
  };

  await t.test('rotates only the authenticated tenant alias and requires the SMTP envelope recipient', async () => {
    assert.equal((await app.request('/api/email/alias')).status, 401);
    assert.equal((await app.request('/api/email/alias/regenerate', { method: 'POST' })).status, 401);
    assert.notEqual(original, other);
    assert.equal(await alias(a), original);
    current = await alias(a, true);
    assert.notEqual(current, original);
    assert.equal(await alias(a), current);
    assert.equal(await alias(b), other);
    const old = await cloudflare({ ...newsletter, recipient: original, to: current });
    assert.equal(old.status, 404);
    for (const recipient of [current + ', ' + other, current.replace('@', '+test@'), 'Unrelated <' + current + '>', current + '.test']) {
      assert.equal((await cloudflare({ ...newsletter, recipient })).status, 400);
    }
    assert.equal((await cloudflare({ ...newsletter, recipient: current }, 'invalid')).status, 401);
    assert.deepEqual(await items(a), []);
    assert.deepEqual(await items(b), []);
  });

  await t.test('deduplicates Cloudflare deliveries and preserves safe newsletter layout', async () => {
    const body = { ...newsletter, recipient: current, to: other };
    for (const response of await Promise.all([cloudflare(body), cloudflare(body)])) {
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { accepted: true });
    }
    const feed = await items(a);
    assert.equal(feed.length, 1);
    const [item] = feed;
    assert.ok(item);
    assert.deepEqual([item.kind, item.status, item.location, item.isRead], ['email', 'ready', 'feed', false]);
    assert.match(item.html, /<table>/);
    assert.match(item.html, /href="https:\/\/example\.com\/confirm\?code=1"/);
    assert.match(item.html, /src="https:\/\/example\.com\/logo\.png"[^>]*referrerpolicy="no-referrer"/);
    assert.doesNotMatch(item.html, /javascript:|onerror|<script|unsafe script/);
    assert.match(item.markdown, /Confirm/);
    assert.deepEqual(await items(b), []);
    assert.equal((await cloudflare({ ...body, recipient: other })).status, 200);
    const [otherItem] = await items(b);
    assert.ok(otherItem);
    assert.notEqual(otherItem.sourceId, item.sourceId);
    assert.equal((await app.request('/api/items/' + item.id, { headers: { Cookie: b } })).status, 404);

    const sourceList = await app.request('/api/feeds', { headers: { Cookie: a } });
    assert.equal(sourceList.status, 200);
    const [source] = await sourceList.json() as Source[];
    assert.ok(source);
    assert.deepEqual([source.kind, source.address, source.autoInbox], ['email', 'updates@example.com', false]);
    assert.equal((await app.request('/api/feeds/' + source.id, {
      method: 'PATCH', headers: { Cookie: a, 'Content-Type': 'application/json' }, body: JSON.stringify({ autoInbox: true }),
    })).status, 200);
  });

  await t.test('verifies Mailgun signing data, age, replay, source settings and plain text', async () => {
    const input = {
      from: 'Newsletter <UPDATES@EXAMPLE.COM>', sender: 'bounces@delivery.example.com', recipient: current,
      subject: 'Plain edition', 'body-plain': 'First line\n<Second line>',
      'message-headers': JSON.stringify([['To', other], ['Message-ID', '<plain@id.example.com>']]),
    };
    assert.equal((await mailgun({ ...input, ...signedMailgunFields({ signature: '0'.repeat(64) }) })).status, 401);
    for (const delta of [-360, 360]) {
      const timestamp = String(Math.floor(Date.now() / 1000) + delta);
      assert.equal((await mailgun({ ...input, ...signedMailgunFields({ timestamp }) })).status, 401);
    }
    assert.equal((await mailgun({ ...input, ...signedMailgunFields(), recipient: original, to: current })).status, 404);
    const auth = signedMailgunFields();
    const multipart = new FormData();
    for (const [name, value] of Object.entries({ ...input, ...auth })) multipart.append(name, value);
    multipart.append('attachment-1', new Blob(['synthetic attachment']), 'example.txt');
    const secondDelivery = { ...input, ...auth, recipient: other, 'message-headers': '[]' };
    const responses = await Promise.all([mailgun(multipart), mailgun({ ...input, ...auth })]);
    assert.deepEqual(responses.map(({ status }) => status), [200, 200]);
    assert.equal((await mailgun(secondDelivery)).status, 200);
    assert.equal((await mailgun({ ...input, ...signedMailgunFields() })).status, 200);
    assert.equal((await items(a)).length, 1);
    assert.equal((await items(b)).length, 1);
    const inbox = await items(a, 'inbox');
    assert.deepEqual(inbox.map(item => item.location).sort(), ['feed', 'inbox']);
    const routed = inbox.find(item => item.location === 'inbox');
    assert.equal(routed?.title, 'Plain edition');
    assert.match(routed?.html ?? '', /First line<br \/?>&lt;Second line&gt;/);
  });

  await t.test('rolls back the Mailgun receipt when the item write fails', async () => {
    const form = { ...signedMailgunFields(), sender: newsletter.sender, recipient: current, subject: 'Retry after rollback', 'body-plain': 'Retried message' };
    await db.query("ALTER TABLE items ADD CONSTRAINT test_reject_email CHECK (title <> 'Retry after rollback')");
    try {
      assert.equal((await mailgun(form)).status, 500);
    } finally {
      await db.query('ALTER TABLE items DROP CONSTRAINT test_reject_email');
    }
    assert.equal((await mailgun(form)).status, 200);
    assert.ok((await items(a, 'inbox')).some((item) => item.title === form.subject));
  });

  await t.test('rejects a Mailgun receipt that is no longer fresh at the write boundary', async (subtest) => {
    const timestamp = String(Math.floor(Date.now() / 1000) - 301);
    const applicationTime = Date.now() - 3_000;
    subtest.mock.method(Date, 'now', () => applicationTime);
    const form = { ...signedMailgunFields({ timestamp }), sender: newsletter.sender, recipient: current,
      subject: 'Expired at write', 'body-plain': 'Expired message' };
    assert.equal((await mailgun(form)).status, 401);
    assert.ok(!(await items(a, 'inbox')).some((item) => item.title === form.subject));
  });

  await t.test('rejects oversized JSON, URL-encoded and multipart messages', async () => {
    const oversized = 'x'.repeat(1_250_000);
    assert.equal((await cloudflare({ ...newsletter, recipient: current, text: oversized })).status, 413);
    assert.equal((await mailgun({ ...signedMailgunFields(), 'body-plain': oversized })).status, 413);
    const form = new FormData();
    form.append('attachment-1', new Blob([oversized]), 'oversized.txt');
    assert.equal((await mailgun(form)).status, 413);
  });
});
