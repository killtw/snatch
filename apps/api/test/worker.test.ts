import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate, setTimeout as delay } from 'node:timers/promises';
import { Database, migrate } from '../src/db.js';
import { createRustIngestionClaim } from './support/ingestion-rust.js';
import { startWorker, workOne } from '../src/worker.js';
import type { Ingest } from '../src/worker.js';

async function database(t: TestContext) {
  const db = new Database(':memory:');
  t.after(() => db.end());
  await migrate(db);
  return db;
}

test('a reclaimed ingestion job ignores the original result', { timeout: 2_000 }, async (t) => {
  const db = await database(t);
  const tenantId = randomUUID();
  const itemId = randomUUID();
  const key = [tenantId, itemId];
  const url = 'https://example.com/article';
  await db.query('INSERT INTO tenants (tenant_id) VALUES ($1)', [tenantId]);
  await db.query("INSERT INTO items (tenant_id, id, url, title) VALUES ($1, $2, $3, 'Pending')", [...key, url]);
  await db.query('INSERT INTO ingestion_jobs (tenant_id, item_id, browser_only) VALUES ($1, $2, true)', key);
  const readItem = async () => (await db.query('SELECT title, status FROM items WHERE tenant_id = $1 AND id = $2', key)).rows[0];

  type Result = Awaited<ReturnType<Ingest>>;
  const original = Promise.withResolvers<Result>();
  const replacement = Promise.withResolvers<Result>();
  const started = Promise.withResolvers<void>();
  const reclaimed = Promise.withResolvers<void>();
  const calls: unknown[] = [];
  const oldWork = workOne(db, (...args) => {
    calls.push(args);
    started.resolve();
    return original.promise;
  });
  let newWork: Promise<boolean> | undefined;
  const article = (title: string): Result => ({ status: 'ready', title, html: '<p>Article</p>', markdown: 'Article' });
  try {
    await started.promise;
    assert.equal(await workOne(db, async () => assert.fail('claimed job is still leased')), false);
    await db.query('UPDATE ingestion_jobs SET lease_until = $3 WHERE tenant_id = $1 AND item_id = $2', [...key, new Date(0)]);

    newWork = workOne(db, (...args) => {
      calls.push(args);
      reclaimed.resolve();
      return replacement.promise;
    });
    await reclaimed.promise;
    original.resolve(article('Stale result'));
    assert.equal(await oldWork, true);
    assert.deepEqual(await readItem(), { title: 'Pending', status: 'pending' });

    replacement.resolve(article('Current result'));
    assert.equal(await newWork, true);
    assert.deepEqual(await readItem(), { title: 'Current result', status: 'ready' });
    assert.deepEqual(calls, [[url, true], [url, true]]);
    assert.equal(await workOne(db, async () => assert.fail('completed job is gone')), false);
  } finally {
    original.resolve(article('Stale result'));
    replacement.resolve(article('Current result'));
    await Promise.all([oldWork, newWork]);
  }
});

test('shutdown cancels pending interactive and maintenance timers', { timeout: 2_000 }, async (t) => {
  const db = await database(t);
  let polls = 0;
  const poll = async () => { polls++; return false; };
  const stop = startWorker(db, async () => assert.fail(), { interactive: [poll], maintenance: [poll] });
  await setImmediate();
  await stop();
  assert.equal(polls, 2);
});

const runner = process.env.SNATCH_TEST_RUST_INGESTION_WORKER;
const rustOnly = { skip: !runner, timeout: 10_000 };
const rustApi = process.env.SNATCH_RUST_API_BINARY;
const chromium = process.env.SNATCH_TEST_CHROMIUM;

async function fileDatabase(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'snatch-ingestion-worker-'));
  const path = join(directory, 'test.db');
  const db = new Database(path);
  t.after(async () => {
    await db.end();
    await rm(directory, { recursive: true, force: true });
  });
  await migrate(db);
  return { db, directory, path };
}

async function enqueue(db: Database, tenant: string, id: string) {
  await db.query('INSERT INTO tenants (tenant_id) VALUES ($1)', [tenant]);
  await db.query("INSERT INTO items (tenant_id, id, url, title) VALUES ($1, $2, $3, 'Pending')",
    [tenant, id, 'https://example.com/' + tenant]);
  await db.query('INSERT INTO ingestion_jobs (tenant_id, item_id, browser_only) VALUES ($1, $2, true)', [tenant, id]);
}

test('the Rust API hands off static fallback without spending a Node browser attempt', {
  skip: !rustApi,
  timeout: 10_000,
}, async t => {
  const { db, directory, path } = await fileDatabase(t);
  const webRoot = join(directory, 'web');
  await mkdir(webRoot);
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url!);
    if (req.url === '/blocked') {
      res.writeHead(302, { location: 'http://app./internal' }).end();
    } else {
      res.writeHead(200, { 'content-type': 'text/html' }).end('<title>Fixture</title><p>Loading</p>');
    }
  });
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const origin = 'http://127.0.0.1:' + address.port;
  await db.query("INSERT INTO tenants VALUES ('fixture')");
  for (const [id, browserOnly] of [['browser-only', true], ['fallback', false], ['blocked', false]] as const) {
    await db.query("INSERT INTO items (tenant_id, id, url, title) VALUES ('fixture', $1, $2, 'Pending')", [id, origin + '/' + id]);
    await db.query("INSERT INTO ingestion_jobs (tenant_id, item_id, browser_only) VALUES ('fixture', $1, $2)", [id, browserOnly]);
  }

  const child = spawn(rustApi!, [], {
    env: {
      SNATCH_WEB_ROOT: webRoot,
      SNATCH_RUST_API_PORT: '0',
      SNATCH_RUST_API_DATABASE_PATH: path,
      SNATCH_RUST_API_DATABASE_WRITE: 'true',
      SNATCH_RUST_API_INGESTION_WORKER: 'true',
      ALLOW_PRIVATE_FETCH: 'true',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const exit = once(child, 'exit');
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  t.after(async () => {
    child.kill('SIGTERM');
    assert.deepEqual(await exit, [0, null], stderr);
  });
  const pendingJobs = () => db.query('SELECT item_id, browser_only, attempts, lease_until FROM ingestion_jobs ORDER BY item_id');
  const deadline = AbortSignal.timeout(5_000);
  let jobs = (await pendingJobs()).rows;
  while (!jobs.some(job => job.item_id === 'fallback' && job.browser_only) || jobs.some(job => job.item_id === 'blocked')) {
    assert.equal(child.exitCode, null, stderr);
    await delay(25, undefined, { signal: deadline });
    jobs = (await pendingJobs()).rows;
  }
  assert.deepEqual(jobs, [
    { item_id: 'browser-only', browser_only: true, attempts: 0, lease_until: null },
    { item_id: 'fallback', browser_only: true, attempts: 0, lease_until: null },
  ]);
  assert.deepEqual(requests.sort(), ['/blocked', '/fallback']);

  const nodeCalls: string[] = [];
  const ingest: Ingest = async (url, browserOnly) => {
    assert.equal(browserOnly, true);
    nodeCalls.push(new URL(url).pathname);
    return { status: 'ready', title: 'Rendered', html: '<p>Fixture</p>', markdown: 'Fixture' };
  };
  assert.equal(await workOne(db, ingest), true);
  assert.equal(await workOne(db, ingest), true);
  assert.equal(await workOne(db, ingest), false);
  assert.deepEqual(nodeCalls.sort(), ['/browser-only', '/fallback']);
  assert.deepEqual((await db.query('SELECT id, status FROM items ORDER BY id')).rows, [
    { id: 'blocked', status: 'blocked' },
    { id: 'browser-only', status: 'ready' },
    { id: 'fallback', status: 'ready' },
  ]);
});

test('the Rust API renders dynamic articles through isolated Chromium', {
  skip: process.platform !== 'linux' || !rustApi || !chromium,
  timeout: 40_000,
}, async t => {
  const { db, directory, path } = await fileDatabase(t);
  const webRoot = join(directory, 'web');
  const profiles = join(directory, 'profiles');
  await Promise.all([mkdir(webRoot), mkdir(profiles)]);
  const externalRequests: string[] = [];
  const external = createServer((req, res) => {
    externalRequests.push(req.url!);
    res.writeHead(200, { 'content-type': 'application/javascript', 'access-control-allow-origin': '*' })
      .end('globalThis.externalScriptRan = true;');
  });
  const listen = async (server: ReturnType<typeof createServer>) => {
    server.listen(0, '127.0.0.1');
    t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    return 'http://127.0.0.1:' + address.port;
  };
  const foreignOrigin = await listen(external);
  const requests: string[] = [];
  const story = 'An article about the coastal railway appeared after JavaScript loaded.';
  const fixture = createServer((req, res) => {
    requests.push(req.method + ' ' + req.url);
    switch (req.url) {
      case '/start':
        res.writeHead(302, { location: '/browser-only' }).end();
        break;
      case '/browser-only': case '/fallback': case '/rss':
        res.writeHead(200, { 'content-type': 'text/html' }).end(
          '<!doctype html><title>Loading</title><article></article>' +
          '<img src="/image"><iframe src="/frame"></iframe>' +
          '<script src="' + foreignOrigin + '/external.js"></script>' +
          '<script src="/redirect-external"></script><script src="/script"></script>',
        );
        break;
      case '/script':
        res.writeHead(302, { location: '/article.js' }).end();
        break;
      case '/redirect-external':
        res.writeHead(302, { location: foreignOrigin + '/redirected.js' }).end();
        break;
      case '/article.js':
        res.writeHead(200, { 'content-type': 'application/javascript' }).end(
          'Promise.allSettled([fetch("/story"), fetch("/head", { method: "HEAD" }), ' +
          'fetch("/post", { method: "POST", body: "fixture" })]).then(async ([story, head, post]) => {' +
          'if (head.value?.headers.get("content-type") !== "text/plain" || post.status !== "rejected" || globalThis.externalScriptRan) return;' +
          'const text = await story.value.text();' +
          'document.title = "Rendered railway";' +
          'document.querySelector("article").innerHTML = "<h1>Rendered railway</h1>" + "<p>" + text.repeat(10) + "</p>";' +
          '});',
        );
        break;
      case '/story':
        res.writeHead(200, { 'content-type': 'text/plain' }).end(story + ' ');
        break;
      case '/head':
        res.writeHead(200, { 'content-type': 'text/plain' }).end();
        break;
      default:
        res.writeHead(404).end();
    }
  });
  const origin = await listen(fixture);
  await db.query("INSERT INTO tenants VALUES ('fixture'), ('other')");
  for (const [id, resource, kind, browserOnly] of [
    ['browser-only', 'start', 'web', true], ['fallback', 'fallback', 'web', false], ['rss', 'rss', 'rss', true],
  ] as const) {
    await db.query(
      "INSERT INTO items (tenant_id, id, url, title, kind, status, markdown, full_content_status) VALUES ('fixture', $1, $2, $3, $4, $5, $6, $7)",
      [id, origin + '/' + resource, 'Original', kind, kind === 'rss' ? 'ready' : 'pending', kind === 'rss' ? 'RSS summary' : '', kind === 'rss' ? 'pending' : null],
    );
    await db.query("INSERT INTO ingestion_jobs (tenant_id, item_id, browser_only) VALUES ('fixture', $1, $2)", [id, browserOnly]);
  }
  await db.query("INSERT INTO items (tenant_id, id, url, title) VALUES ('other', 'browser-only', $1, 'Other tenant')", [origin + '/unused']);

  const child = spawn(rustApi!, [], {
    env: {
      SNATCH_WEB_ROOT: webRoot,
      SNATCH_RUST_API_PORT: '0',
      SNATCH_RUST_API_DATABASE_PATH: path,
      SNATCH_RUST_API_DATABASE_WRITE: 'true',
      SNATCH_RUST_API_INGESTION_WORKER: 'true',
      SNATCH_RUST_API_CHROMIUM: chromium,
      ALLOW_PRIVATE_FETCH: 'true',
      TMPDIR: profiles,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const exit = once(child, 'exit');
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  t.after(async () => {
    child.kill('SIGTERM');
    assert.deepEqual(await exit, [0, null], stderr);
  });
  const deadline = AbortSignal.timeout(32_000);
  while ((await db.query('SELECT item_id FROM ingestion_jobs')).rows.length > 0) {
    assert.equal(child.exitCode, null, stderr);
    await delay(100, undefined, { signal: deadline });
  }
  const { rows } = await db.query<{
    tenant_id: string; id: string; title: string; status: string; html: string; markdown: string;
    full_content_status: string | null; full_html: string; full_markdown: string;
  }>('SELECT tenant_id, id, title, status, html, markdown, full_content_status, full_html, full_markdown FROM items ORDER BY tenant_id, id');
  assert.equal(rows.length, 4);
  for (const id of ['browser-only', 'fallback']) {
    const row = rows.find(row => row.tenant_id === 'fixture' && row.id === id);
    assert.ok(row);
    assert.equal(row.status, 'ready');
    assert.equal(row.title, 'Rendered railway');
    assert.ok(row.html.includes(story));
    assert.ok(row.markdown.includes(story));
  }
  const rss = rows.find(row => row.id === 'rss');
  assert.ok(rss);
  assert.equal(rss.title, 'Original');
  assert.equal(rss.markdown, 'RSS summary');
  assert.equal(rss.full_content_status, 'ready');
  assert.ok(rss.full_html.includes(story));
  assert.ok(rss.full_markdown.includes(story));
  const other = rows.find(row => row.tenant_id === 'other');
  assert.equal(other?.title, 'Other tenant');
  assert.equal(other.status, 'pending');
  assert.equal(other.markdown, '');
  assert.deepEqual(externalRequests, []);
  assert.deepEqual(requests.toSorted(), [
    'GET /start', 'GET /browser-only', 'GET /fallback', 'GET /fallback', 'GET /rss',
    ...Array.from({ length: 3 }, () => ['GET /redirect-external', 'GET /script', 'GET /article.js', 'GET /story', 'HEAD /head']).flat(),
  ].sort());
  assert.deepEqual(await readdir(profiles), []);
});

test('an expired Rust lease cannot write or reschedule a job before it is reclaimed', rustOnly, async t => {
  const { db } = await fileDatabase(t);
  const id = randomUUID();
  const claim = createRustIngestionClaim(db, runner!);
  await enqueue(db, 'fixture', id);
  const stale = await claim(90_000);
  assert.ok(stale);
  await db.query('UPDATE ingestion_jobs SET lease_until = $1', [new Date(0)]);
  await stale.finish(undefined);
  await stale.finish({ status: 'ready', title: 'Stale', html: '<p>Stale</p>', markdown: 'Stale' });
  assert.deepEqual((await db.query('SELECT status, title FROM items')).rows, [{ status: 'pending', title: 'Pending' }]);
  const current = await claim(90_000);
  assert.ok(current);
  await current.finish({ status: 'ready', title: 'Current', html: '<p>Current</p>', markdown: 'Current' });
  assert.deepEqual((await db.query('SELECT status, title FROM items')).rows, [{ status: 'ready', title: 'Current' }]);
});

test('concurrent Rust workers claim once and reclaiming fences stale writes', rustOnly, async t => {
  const { db, path } = await fileDatabase(t);
  const other = new Database(path);
  const id = randomUUID();
  await enqueue(db, 'first', id);
  const first = createRustIngestionClaim(db, runner!);
  const second = createRustIngestionClaim(other, runner!);
  const attempts = await Promise.all([first(90_000), second(90_000)]).finally(() => other.end());
  const jobs = attempts.filter(job => job !== undefined);
  assert.equal(jobs.length, 1);
  const [stale] = jobs;
  assert.ok(stale);
  assert.equal(await first(90_000), undefined);

  await db.query('UPDATE ingestion_jobs SET lease_until = $1', [new Date(0)]);
  await enqueue(db, 'other', id);
  const reopened = new Database(path);
  try {
    const claim = createRustIngestionClaim(reopened, runner!);
    const current = await claim(90_000);
    assert.ok(current);
    assert.equal(current.url, 'https://example.com/first');
    assert.equal(current.browserOnly, true);
    await stale.finish(undefined);
    await stale.finish({ status: 'ready', title: 'Stale', html: '', markdown: 'Stale' });
    const remaining = await claim(90_000);
    assert.equal(remaining?.url, 'https://example.com/other');
    await current.finish({ status: 'ready', title: 'Current', html: '', markdown: 'Current' });
  } finally {
    await reopened.end();
  }
  const { rows } = await db.query('SELECT tenant_id, status, title FROM items ORDER BY tenant_id');
  assert.deepEqual(rows, [
    { tenant_id: 'first', status: 'ready', title: 'Current' },
    { tenant_id: 'other', status: 'pending', title: 'Pending' },
  ]);
});

test('Node can reopen the queue and recover a claim abandoned by Rust', rustOnly, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'snatch-ingestion-reopen-'));
  const path = join(directory, 'test.db');
  t.after(() => rm(directory, { recursive: true, force: true }));
  const db = new Database(path);
  try {
    await migrate(db);
    await enqueue(db, 'restart', randomUUID());
    assert.ok(await createRustIngestionClaim(db, runner!)(90_000));
  } finally {
    await db.end();
  }

  const reopened = new Database(path);
  try {
    assert.equal(await workOne(reopened, async () => assert.fail('claimed job is still leased')), false);
    await reopened.query('UPDATE ingestion_jobs SET lease_until = $1', [new Date(0)]);
    assert.equal(await workOne(reopened, async () => ({ status: 'ready', title: 'Recovered', html: '', markdown: 'Recovered' })), true);
    assert.deepEqual((await reopened.query('SELECT status, title FROM items')).rows, [{ status: 'ready', title: 'Recovered' }]);
  } finally {
    await reopened.end();
  }
});

test('an idle Rust queue does not need to launch its executable', rustOnly, async t => {
  const { db, directory } = await fileDatabase(t);
  const executable = join(directory, 'worker');
  await copyFile(runner!, executable);
  const claim = createRustIngestionClaim(db, executable);
  await rm(executable);
  assert.equal(await claim(90_000), undefined);
  await enqueue(db, 'due', randomUUID());
  await assert.rejects(claim(90_000), { message: 'Rust ingestion worker failed' });
});

test('Rust retries with backoff and never fetches beyond the third attempt', rustOnly, async t => {
  const { db } = await fileDatabase(t);
  const claim = createRustIngestionClaim(db, runner!);
  await enqueue(db, 'retry', randomUUID());
  await enqueue(db, 'abandoned', randomUUID());
  await db.query('UPDATE ingestion_jobs SET available_at = $1 WHERE tenant_id = $2', [new Date('2099-01-01'), 'abandoned']);
  let fetches = 0;
  const fail: Ingest = async () => { fetches++; throw new Error('Synthetic fetch failure'); };
  for (const seconds of [2, 4]) {
    const start = Date.now();
    assert.equal(await workOne(db, fail, undefined, claim), true);
    const { rows: [job] } = await db.query<{ available_at: Date; lease_until: Date | null }>(
      'SELECT available_at, lease_until FROM ingestion_jobs WHERE tenant_id = $1', ['retry'],
    );
    assert.equal(job?.lease_until, null);
    assert.ok(job && job.available_at.getTime() >= start + seconds * 1000);
    assert.ok(job.available_at.getTime() <= Date.now() + seconds * 1000);
    assert.equal(await workOne(db, fail, undefined, claim), false);
    await db.query('UPDATE ingestion_jobs SET available_at = $1 WHERE tenant_id = $2', [new Date(0), 'retry']);
  }
  assert.equal(await workOne(db, fail, undefined, claim), true);
  assert.equal(fetches, 3);
  assert.equal(await workOne(db, fail, undefined, claim), false);

  await db.query('UPDATE ingestion_jobs SET attempts = 2, available_at = $1 WHERE tenant_id = $2', [new Date(0), 'abandoned']);
  assert.equal((await claim(90_000))?.shouldFetch, true);
  await db.query('UPDATE ingestion_jobs SET lease_until = $1', [new Date(0)]);
  assert.equal(await workOne(db, fail, undefined, claim), true);
  assert.equal(fetches, 3);
  assert.equal(await workOne(db, fail, undefined, claim), false);
  assert.deepEqual((await db.query('SELECT DISTINCT status, title FROM items')).rows, [{ status: 'blocked', title: 'Pending' }]);
});

test('the normal worker loop can consume the Rust queue', rustOnly, async t => {
  const { db } = await fileDatabase(t);
  await enqueue(db, 'worker', randomUUID());
  await db.query(
    'INSERT INTO outbound_targets (tenant_id, id, url, signing_secret, enabled, events) VALUES ($1, $2, $3, $4, 1, $5)',
    ['worker', randomUUID(), 'https://example.com/webhook', 'synthetic-fixture', ['item.updated']],
  );
  const started = Promise.withResolvers<void>();
  const stop = startWorker(db, async () => {
    started.resolve();
    return { status: 'ready', title: 'Fetched', html: '', markdown: 'Fetched' };
  }, { interactive: [], maintenance: [], claimIngestion: createRustIngestionClaim(db, runner!) });
  t.after(stop);
  await started.promise;
  await stop();
  assert.deepEqual((await db.query('SELECT status, markdown FROM items')).rows, [{ status: 'ready', markdown: 'Fetched' }]);
  assert.deepEqual((await db.query('SELECT event FROM outbound_deliveries')).rows, [{ event: 'item.updated' }]);
});
