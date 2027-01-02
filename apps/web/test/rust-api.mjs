import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';

async function startRust(t) {
  assert.ok(process.env.SNATCH_RUST_API_BINARY, 'Set SNATCH_RUST_API_BINARY to the built snatch-api executable');
  const binary = resolve(process.env.SNATCH_RUST_API_BINARY);
  const webRoot = fileURLToPath(new URL('../dist/', import.meta.url));
  await access(join(webRoot, 'index.html'));
  const dir = await mkdtemp(join(tmpdir(), 'snatch-web-rust-'));
  let api;
  let closed;
  t.after(async () => {
    try {
      if (!api) return;
      api.kill('SIGTERM');
      const exited = await Promise.race([closed, delay(5000, null, { ref: false })]);
      if (!exited) api.kill('SIGKILL');
      assert.deepEqual(await closed, { code: 0, signal: null }, 'Rust API should shut down cleanly');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  // An allowlist keeps inherited configuration and background workers out of the fixture.
  const options = {
    cwd: dir,
    env: {
      TMPDIR: dir,
      SNATCH_WEB_ROOT: webRoot,
      SNATCH_RUST_API_HOST: '127.0.0.1',
      SNATCH_RUST_API_PORT: '0',
      SNATCH_RUST_API_DATABASE_PATH: join(dir, 'snatch.db'),
      SNATCH_RUST_API_DATABASE_WRITE: 'true',
      SINGLE_USER_MODE: 'false',
      ALLOW_SIGNUP: 'true',
      ALLOW_PRIVATE_FETCH: 'true',
    },
  };
  await promisify(execFile)(binary, ['migrate'], { ...options, timeout: 15_000, signal: t.signal });
  api = spawn(binary, [], { ...options, stdio: ['ignore', 'pipe', 'inherit'] });
  closed = new Promise((done) => api.once('close', (code, signal) => done({ code, signal })));
  await once(api, 'spawn', { signal: t.signal });
  const signal = AbortSignal.any([t.signal, AbortSignal.timeout(15_000)]);
  const lines = createInterface({ input: api.stdout, signal });
  try {
    for await (const line of lines) {
      const address = /^Snatch Rust API listening on (http:\/\/127\.0\.0\.1:\d+)$/.exec(line)?.[1];
      if (address) return address;
    }
    throw new Error('Rust API did not report a listening port', { cause: signal.reason });
  } finally {
    lines.close();
    api.stdout.resume();
  }
}

test('Rust serves the reader and persists saved links, RSS subscriptions and read state', { timeout: 60_000 }, async (t) => {
  const browser = await chromium.launch({ timeout: 15_000 });
  t.after(() => browser.close());
  const base = await startRust(t);
  const email = 'reader@example.invalid';
  const password = randomUUID();
  const article = 'https://example.invalid/reading-fixture';
  const feedServer = createServer((request, response) => {
    if (request.url === '/') {
      response.writeHead(200, { 'Content-Type': 'text/html' }).end('<link rel="alternate" type="application/rss+xml" href="/feed.xml">');
    } else if (request.url === '/feed.xml') {
      response.writeHead(200, { 'Content-Type': 'application/rss+xml' }).end('<rss version="2.0"><channel><title>Discovered Fixture RSS</title><link>https://example.invalid</link><description>Fixture feed</description></channel></rss>');
    } else response.writeHead(404).end();
  });
  feedServer.listen(0, '127.0.0.1');
  await once(feedServer, 'listening');
  t.after(() => new Promise((done) => feedServer.close(done)));
  const website = 'http://127.0.0.1:' + feedServer.address().port;
  const feedTitle = 'Fixture RSS';
  const button = (scope, name) => scope.getByRole('button', { name, exact: true });

  async function openReader() {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(8000);
    await page.route('**/*', (route) => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
    await page.goto(base, { timeout: 8000 });
    await page.getByRole('heading', { name: 'Sign in', exact: true }).waitFor();
    return page;
  }

  const page = await openReader();
  await button(page, 'Create an account').click();
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await button(page, 'Create account').click();

  const nav = page.getByRole('complementary', { name: 'Library navigation' });
  await button(nav, 'Save a link').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Article URL').fill(article);
  await button(dialog, 'Save link').click();
  const reader = page.getByRole('main', { name: 'Reader' });
  await reader.getByRole('heading', { name: article, exact: true }).waitFor();
  await button(reader, 'Later').click();
  await page.getByText('Moved to Later.', { exact: true }).waitFor();
  await button(nav, 'Later').click();
  const list = page.getByRole('region', { name: 'Reading list' });
  await button(list, article).click();
  await button(reader, 'Mark read').click();
  await button(reader, 'Mark unread').waitFor();

  await button(nav, 'Manage sources').click();
  const sources = page.getByRole('main', { name: 'Sources' });
  await button(sources, 'Add').click();
  await dialog.getByLabel('Website or RSS URL').fill(website);
  await dialog.getByLabel('Title (optional)').fill(feedTitle);
  await button(dialog, 'Subscribe').click();
  await dialog.waitFor({ state: 'hidden' });
  await sources.getByRole('button', { name: /Fixture RSS 127[.]0[.]0[.]1/ }).waitFor();
  await page.close();

  const returning = await openReader();
  await returning.getByLabel('Email').fill(email);
  await returning.getByLabel('Password').fill(password);
  await button(returning, 'Sign in').click();
  const returningNav = returning.getByRole('complementary', { name: 'Library navigation' });
  await button(returningNav, feedTitle).waitFor();
  await returning.reload({ timeout: 8000 });
  await button(returningNav, feedTitle).waitFor();
  await button(returningNav, 'Later').click();
  await button(returning.getByRole('region', { name: 'Reading list' }), article).click();
  const returningReader = returning.getByRole('main', { name: 'Reader' });
  await returningReader.getByRole('heading', { name: article, exact: true }).waitFor();
  await button(returningReader, 'Mark unread').waitFor();
});
