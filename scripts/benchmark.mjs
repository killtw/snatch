import assert from 'node:assert/strict';
import { execFile, fork, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { availableParallelism, loadavg, release, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { dynamicCount, feedCount, marker, rssTitle, startFixture } from './benchmark-fixture.mjs';
import { distribution, sampleIntervalMs, startSampling } from './benchmark-metrics.mjs';

const idleMs = 5_000;
const timeoutMs = 90_000;
const pollIntervalMs = 50;
const concurrency = 8;
const readRounds = 15;
const itemPage = '/items?location=feed&fields=summary&limit=100';
const feedsOnly = process.argv.includes('--feeds-only');
const multiHost = process.argv.includes('--rss-multi-host');
const feedDelayMs = multiHost ? 80 : 0;

async function parallel(tasks, run) {
  const results = await Promise.allSettled(tasks.map(run));
  const failure = results.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
  return results.map(result => result.value);
}

async function batches(tasks, run) {
  for (let i = 0; i < tasks.length; i += concurrency) {
    await parallel(tasks.slice(i, i + concurrency), run);
  }
}

function trackChild(name, child, children, run) {
  const exited = new Promise(resolve => {
    child.once('error', error => {
      run.abort(error);
      resolve(error);
    });
    child.once('exit', (code, signal) => {
      const error = new Error(name + ' exited (' + (signal ?? code) + ')');
      run.abort(error);
      resolve(code === 0 ? undefined : error);
    });
  });
  children.push({ name, child, exited });
  return child;
}

function startChild(name, env, children, run) {
  return trackChild(name, fork(new URL('./benchmark-service.mjs', import.meta.url), [name], {
    env, execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'], cwd: env.TMPDIR, detached: true,
  }), children, run);
}

async function startRust(binary, chromium, env, children, run) {
  const options = {
    cwd: env.TMPDIR,
    env: {
      ...env,
      SNATCH_WEB_ROOT: join(env.TMPDIR, 'web'),
      SNATCH_RUST_API_HOST: '127.0.0.1', SNATCH_RUST_API_PORT: '0',
      SNATCH_RUST_API_DATABASE_PATH: join(env.TMPDIR, 'snatch.db'), SNATCH_RUST_API_DATABASE_WRITE: 'true',
      SNATCH_RUST_API_STORAGE_DIR: env.TMPDIR,
      SINGLE_USER_MODE: 'false', ALLOW_SIGNUP: 'true',
      ALLOW_PRIVATE_FETCH: 'true', ALLOW_PRIVATE_WEBHOOKS: 'true',
      APP_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      SNATCH_RUST_API_INGESTION_WORKER: 'true', SNATCH_RUST_API_CHROMIUM: chromium,
      SNATCH_RUST_API_RSS_WORKER: 'true', SNATCH_RUST_API_OUTBOUND_WORKER: 'true', SNATCH_RUST_API_AI_WORKER: 'true',
      SNATCH_RUST_API_EBOOK_WORKER: 'true', SNATCH_RUST_API_BOOK_CLEANUP: 'true',
    },
  };
  const signal = AbortSignal.any([run.signal, AbortSignal.timeout(30_000)]);
  await promisify(execFile)(binary, ['migrate'], { ...options, signal });
  const app = trackChild('rust', spawn(binary, [], {
    ...options, detached: true, stdio: ['ignore', 'pipe', 'inherit'],
  }), children, run);
  const lines = createInterface({ input: app.stdout, signal });
  try {
    for await (const line of lines) {
      const match = /^Snatch Rust API listening on http:\/\/127\.0\.0\.1:(\d+)$/.exec(line);
      if (match) return { app, port: Number(match[1]) };
    }
    signal.throwIfAborted();
    throw new Error('Rust API did not report a listening port');
  } finally {
    lines.close();
    app.stdout.resume();
  }
}

function killGroup(pid, signal) {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

async function closeChild({ name, child, exited }, chromiumPid) {
  const grace = new AbortController();
  try {
    child.kill('SIGTERM');
    const stopped = await Promise.race([exited.then(() => true), delay(5000, false, { signal: grace.signal })]);
    if (!stopped) {
      killGroup(child.pid, 'SIGKILL');
      await exited;
      throw new Error('Benchmark child needed SIGKILL');
    }
    const error = await exited;
    if (error) throw error;
  } finally {
    grace.abort();
    // Playwright creates a separate process group for Chromium.
    killGroup(chromiumPid, 'SIGKILL');
    if (name === 'rust') killGroup(child.pid, 'SIGKILL');
  }
}

function client(origin) {
  let cookie;
  return async function api(path, { method = 'GET', body, type = 'application/json', signal, timings } = {}) {
    const start = performance.now();
    try {
      const res = await fetch(origin + '/api' + path, {
        method, redirect: 'error', signal,
        headers: { ...(cookie && { cookie }), ...(body && { 'content-type': type }) },
        body: type === 'application/json' && body ? JSON.stringify(body) : body,
      });
      const data = await res.json();
      if (!res.ok) throw new Error(method + ' ' + path + ' returned ' + res.status);
      cookie = res.headers.getSetCookie()[0]?.split(';')[0] ?? cookie;
      return data;
    } finally {
      timings?.push(performance.now() - start);
    }
  };
}

async function until(probe, signal) {
  for (;;) {
    signal.throwIfAborted();
    if (await probe()) return;
    await delay(pollIntervalMs, undefined, { signal });
  }
}

async function runScenes({ api, db, fixture, run, pids, report }) {
  let feedItems;
  const feedPaths = Array.from({ length: feedCount }, (_, i) => '/feeds/' + i + '.xml');
  const articleStatus = db.prepare('SELECT id, url, status, full_content_status FROM items');
  const polls = db.prepare('SELECT s.address, p.etag, p.failures, p.lease_until, p.available_at FROM rss_polls p ' +
    'JOIN sources s ON s.tenant_id = p.tenant_id AND s.id = p.source_id');

  function verifyFeedItems(items) {
    assert.equal(items.length, feedCount);
    assert.equal(new Set(items.map(item => item.url)).size, feedCount);
    for (const item of items) {
      const number = Number(new URL(item.url).pathname.split('/').at(-1));
      assert.ok(Number.isInteger(number) && number >= 0 && number < feedCount);
      assert.equal(item.url, fixture.origin + '/static/' + number);
      assert.equal(item.kind, 'rss');
      assert.equal(item.status, 'ready');
      assert.equal(item.title, rssTitle(number));
    }
  }

  async function readFeedItems(read) {
    const secondPage = '&offset=100';
    const pages = await parallel([itemPage, itemPage + secondPage, itemPage + '&offset=120'], path => read(path));
    const items = pages.flat();
    verifyFeedItems(items);
    return items;
  }

  async function scene(name, expected, work) {
    const timings = [];
    const queueFinished = new Map();
    const verified = new Set();
    const result = { name, expected };
    report.scenes.push(result);
    const stopSampling = await startSampling(pids);
    const signal = AbortSignal.any([run.signal, AbortSignal.timeout(timeoutMs)]);
    const start = performance.now();
    const check = {
      signal, start,
      call: (path, options) => api(path, { ...options, signal, timings }),
      verify: (path, options) => api(path, { ...options, signal }),
      finished: (key, started) => {
        if (!queueFinished.has(key)) queueFinished.set(key, performance.now() - started);
      },
      passed: key => verified.add(key),
    };
    try {
      await work(check);
      signal.throwIfAborted();
      assert.equal(verified.size, expected, 'Incorrect verified count for ' + name);
    } catch (error) {
      result.error = (signal.aborted ? signal.reason : error).message;
      throw error;
    } finally {
      result.wallMs = performance.now() - start;
      result.api = distribution(timings);
      result.queueCompletion = distribution([...queueFinished.values()]);
      result.completed = verified.size;
      result.failed = expected - verified.size;
      result.successRate = verified.size / expected;
      if (name.startsWith('feeds-')) result.peakFeedRequests = fixture.feedPeaks();
      Object.assign(result, await stopSampling());
    }
  }

  await scene('idle', 1, async ({ signal, call, passed }) => {
    await delay(idleMs, undefined, { signal });
    assert.deepEqual(await call('/health'), { status: 'ok' });
    assert.equal(fixture.requests.size, 0);
    assert.equal(articleStatus.all().length, 0);
    assert.equal(polls.all().length, 0);
    passed('idle');
  });

  for (const status of [200, 304]) {
    await scene(status === 200 ? 'feeds-first' : 'feeds-304', feedCount, async check => {
      fixture.resetFeedPeaks();
      const horizon = new Date(Date.now() + 10 * 60_000).toISOString();
      if (status === 200) {
        const opml = '<?xml version="1.0"?><opml version="2.0"><body>' + feedPaths.map((path, i) =>
          '<outline type="rss" text="' + rssTitle(i) + '" xmlUrl="' + fixture.feedUrl(i, path) + '"/>',
        ).join('') + '</body></opml>';
        assert.deepEqual(await check.call('/feeds/opml', { method: 'POST', body: opml, type: 'text/xml' }), { imported: feedCount });
      } else {
        fixture.requests.clear();
        const change = db.prepare("UPDATE rss_polls SET available_at = '2000-01-01T00:00:00.000000Z'").run();
        assert.equal(change.changes, feedCount);
      }
      await until(() => {
        const state = polls.all();
        let finished = 0;
        for (const poll of state) {
          assert.equal(poll.failures, 0, 'Feed worker recorded a failure for ' + poll.address);
          if (!poll.lease_until && poll.available_at > horizon) {
            const path = new URL(poll.address).pathname;
            assert.deepEqual(fixture.requests.get(path), [{ status, conditional: status === 304 }]);
            assert.ok(poll.etag, 'Feed did not preserve its ETag');
            check.finished(path, check.start);
            finished++;
          }
        }
        return finished === feedCount;
      }, check.signal);
      const peaks = fixture.feedPeaks();
      assert.ok(peaks.global >= 1 && peaks.global <= report.rssConcurrency, 'RSS global request limit violated');
      for (const peak of Object.values(peaks.byHost)) {
        assert.ok(peak <= Math.min(report.rssConcurrency, report.rssHostConcurrency), 'RSS host request limit violated');
      }
      if (multiHost) assert.equal(Object.keys(peaks.byHost).length, 3);
      const items = await readFeedItems(check.call);
      if (status === 304) {
        const sortedIds = rows => rows.map(row => row.id).sort();
        assert.deepEqual(sortedIds(items), sortedIds(feedItems), 'Conditional polling changed item identities');
      }
      feedItems = items;
      for (const item of items) check.passed(item.id);
    });
  }

  if (feedsOnly) return;

  async function ingestBatch(check, jobs, rss) {
    const pending = new Map();
    await batches(jobs, async job => {
      const started = performance.now();
      const response = rss
        ? await check.call('/items/' + job.id + '/full-content', { method: 'POST', body: {} })
        : await check.call('/items', { method: 'POST', body: { url: fixture.origin + job.path } });
      assert.ok(response.id);
      if (rss) assert.equal(response.fullContentStatus, 'pending');
      pending.set(response.id, { ...job, started });
    });
    await until(async () => {
      const settled = articleStatus.all().filter(row => pending.has(row.id) &&
        (rss ? row.full_content_status : row.status) !== 'pending');
      for (const row of settled) check.finished(row.id, pending.get(row.id).started);
      await batches(settled, async row => {
        const { path } = pending.get(row.id);
        const item = await check.verify('/items/' + row.id);
        const body = marker(path);
        assert.equal(item.url, fixture.origin + path);
        assert.equal(rss ? item.fullContentStatus : item.status, 'ready', 'Extraction failed for ' + path);
        assert.ok((rss ? item.fullHtml : item.html).includes(body), 'HTML missing ' + body);
        assert.ok((rss ? item.fullMarkdown : item.markdown).includes(body), 'Markdown missing ' + body);
        assert.deepEqual(fixture.requests.get(path), Array.from({ length: rss ? 1 : 2 }, () => ({ status: 200, conditional: false })));
        if (!rss) assert.deepEqual(fixture.requests.get(path + '.js'), [{ status: 200, conditional: false }]);
        check.passed(row.id);
        pending.delete(row.id);
      });
      return pending.size === 0;
    }, check.signal);
  }

  await scene('batch-full-text', feedCount, check => ingestBatch(check,
    feedItems.map(item => ({ id: item.id, path: new URL(item.url).pathname })), true));
  await scene('dynamic-pages', dynamicCount, check => ingestBatch(check,
    Array.from({ length: dynamicCount }, (_, i) => ({ path: '/dynamic/' + i })), false));

  await scene('concurrent-reads', concurrency * readRounds * 2, async check => {
    const expectedIds = new Set(feedItems.map(item => item.id));
    await parallel(Array.from({ length: concurrency }, (_, i) => i), async lane => {
      for (let i = 0; i < readRounds; i++) {
        const page = await check.call(itemPage);
        assert.equal(page.length, 100);
        assert.equal(new Set(page.map(item => item.id)).size, 100);
        assert.ok(page.every(item => expectedIds.has(item.id)));
        check.passed(lane + '/' + i + '/list');
        const expected = feedItems[lane * readRounds + i];
        const detail = await check.call('/items/' + expected.id);
        assert.equal(detail.id, expected.id);
        assert.equal(detail.fullContentStatus, 'ready');
        assert.ok(detail.fullMarkdown.includes(marker(new URL(expected.url).pathname)));
        check.passed(lane + '/' + i + '/detail');
      }
    });
  });
}

async function main() {
  assert.equal(process.versions.node.split('.')[0], '24', 'Use Node.js 24 from devbox');
  assert.ok(process.platform === 'darwin' || process.platform === 'linux', 'Use macOS or Linux');
  const directory = await mkdtemp(join(tmpdir(), 'snatch-benchmark-'));
  const run = new AbortController();
  const onSignal = signal => run.abort(new Error('Interrupted by ' + signal));
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  const report = {
    schemaVersion: 1,
    node: process.version, platform: process.platform, release: release(), arch: process.arch,
    parallelism: availableParallelism(), initialLoadAverage: loadavg(),
    workload: { feedCount, dynamicCount, idleMs, concurrency, readRounds, sampleIntervalMs, pollIntervalMs, timeoutMs, feedsOnly, multiHost, feedDelayMs },
    scenes: [],
  };
  const rustBinary = process.env.SNATCH_RUST_API_BINARY;
  const chromium = process.env.SNATCH_TEST_CHROMIUM;
  const extractorPath = process.env.SNATCH_RUST_EXTRACTOR;
  const feedParserPath = process.env.SNATCH_RUST_FEED_PARSER;
  const transportPath = process.env.SNATCH_RUST_TRANSPORT;
  const rssLimit = process.env.SNATCH_RSS_CONCURRENCY;
  report.backend = rustBinary === undefined ? 'node' : 'rust';
  report.chromiumMode = rustBinary === undefined ? 'playwright-server' : 'isolated-per-job';
  report.extractor = rustBinary === undefined && extractorPath === undefined ? 'typescript' : 'rust';
  const children = [];
  let fixture;
  let db;
  let chromiumPid;
  try {
    const profile = join(directory, 'profile');
    await Promise.all([mkdir(profile), mkdir(join(directory, 'web'))]);
    fixture = await startFixture({ multiHost, feedDelayMs });
    const env = {
      NODE_ENV: 'production', PATH: process.env.PATH, HOME: profile, TMPDIR: directory,
      XDG_CONFIG_HOME: profile, XDG_CACHE_HOME: profile, XDG_DATA_HOME: profile,
    };
    const databasePath = join(directory, 'snatch.db');
    let port;
    let pids;
    if (rustBinary !== undefined) {
      assert.equal(process.platform, 'linux', 'The isolated Rust browser requires Linux');
      assert.ok(isAbsolute(rustBinary), 'Set SNATCH_RUST_API_BINARY to an absolute API binary path');
      assert.ok(chromium && isAbsolute(chromium), 'Set SNATCH_TEST_CHROMIUM to an absolute Chromium path');
      const rust = await startRust(rustBinary, chromium, env, children, run);
      port = rust.port;
      pids = { appPid: rust.app.pid };
      Object.assign(report, { feedParser: 'rust', transport: 'rust', rssConcurrency: 1, rssHostConcurrency: 1 });
    } else {
      const browser = startChild('browser', {
        ...env, PLAYWRIGHT_BROWSERS_PATH: '0', ...(chromium !== undefined && { SNATCH_TEST_CHROMIUM: chromium }),
      }, children, run);
      const startup = { signal: AbortSignal.any([run.signal, AbortSignal.timeout(30_000)]) };
      const [browserInfo] = await once(browser, 'message', startup);
      chromiumPid = browserInfo.chromiumPid;
      const app = startChild('app', {
        ...env, STORAGE_DIR: directory,
        ...(extractorPath !== undefined && { SNATCH_RUST_EXTRACTOR: extractorPath }),
        ...(feedParserPath !== undefined && { SNATCH_RUST_FEED_PARSER: feedParserPath }),
        ...(transportPath !== undefined && { SNATCH_RUST_TRANSPORT: transportPath }),
        ...(rssLimit !== undefined && { SNATCH_RSS_CONCURRENCY: rssLimit }),
        BROWSER_URL: browserInfo.endpoint, ALLOW_PRIVATE_FETCH: 'true',
      }, children, run);
      const [appInfo] = await once(app, 'message', { signal: AbortSignal.any([run.signal, AbortSignal.timeout(30_000)]) });
      assert.equal(appInfo.feedParser, feedParserPath === undefined ? 'typescript' : 'rust');
      assert.equal(appInfo.transportBackend, transportPath === undefined ? 'typescript' : 'rust');
      port = appInfo.port;
      pids = { appPid: app.pid, browserPid: browser.pid, chromiumPid };
      Object.assign(report, {
        feedParser: appInfo.feedParser, transport: appInfo.transportBackend,
        rssConcurrency: appInfo.rss, rssHostConcurrency: appInfo.rssHostConcurrency,
      });
    }
    const api = client('http://127.0.0.1:' + port);
    await api('/auth/signup', {
      method: 'POST', body: { email: 'benchmark@example.invalid', password: randomUUID() },
      signal: AbortSignal.any([run.signal, AbortSignal.timeout(10_000)]),
    });
    db = new DatabaseSync(databasePath);
    db.exec('PRAGMA busy_timeout = 1000');
    await runScenes({ api, db, fixture, run, pids, report });
  } catch (error) {
    report.error = (run.signal.aborted ? run.signal.reason : error).message;
  } finally {
    const cleanup = [];
    for (const child of children.reverse()) {
      try {
        await closeChild(child, child.name === 'browser' ? chromiumPid : undefined);
      } catch (error) {
        cleanup.push(error.message);
      }
    }
    try { db?.close(); } catch (error) { cleanup.push(error.message); }
    try { await fixture?.close(); } catch (error) { cleanup.push(error.message); }
    try { await rm(directory, { recursive: true, force: true }); } catch (error) { cleanup.push(error.message); }
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    if (cleanup.length) report.cleanupErrors = cleanup;
  }
  report.ok = !report.error && !report.cleanupErrors;
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  if (!report.ok) process.exitCode = 1;
}

await main();
