import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readdir, rm, stat, symlink } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const binary = process.env.SNATCH_STANDALONE_BINARY ??
  fileURLToPath(new URL('../target/release/snatch', import.meta.url));
const email = 'standalone@example.test';
const password = randomUUID();

async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'snatch-standalone-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const executable = join(cwd, 'snatch');
  await copyFile(binary, executable);
  return { cwd, executable };
}

function run({ cwd, executable }, args, input) {
  const result = spawnSync(executable, args, { cwd, env: {}, input, encoding: 'utf8', timeout: 10_000 });
  assert.ifError(result.error);
  return result;
}

async function start(t, { cwd, executable }) {
  const child = spawn(executable, ['serve', '--port', '0'], {
    cwd,
    env: {
      TMPDIR: cwd,
      AUTO_LOGIN_SINGLE_USER: 'true',
      ALLOW_SIGNUP: 'true',
      ALLOW_PRIVATE_FETCH: 'true',
      SNATCH_RUST_API_HOST: '0.0.0.0',
      SNATCH_WEB_ROOT: '/missing-reader',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  const stop = async () => {
    child.kill('SIGTERM');
    return closed;
  };
  t.after(stop);
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout });
  try {
    const [line] = await Promise.race([
      once(lines, 'line', { signal: AbortSignal.any([t.signal, AbortSignal.timeout(5_000)]) }),
      closed.then(() => assert.fail('Snatch exited before startup: ' + stderr)),
    ]);
    assert.match(line, /^Snatch Rust API listening on /);
    const url = new URL(line.split(' ').at(-1));
    assert.equal(url.hostname, '127.0.0.1');
    return { url, stop };
  } finally {
    lines.close();
    child.stdout.resume();
  }
}

function status(url, path, host) {
  return new Promise((resolve, reject) => {
    const req = request(new URL(path, url), { headers: { Host: host } }, response => {
      response.resume();
      response.once('end', () => resolve(response.statusCode));
    });
    req.once('error', reject);
    req.end();
  });
}

test('standalone serves its embedded Reader and uses a private local account', { timeout: 25_000 }, async t => {
  const files = await fixture(t);
  const version = run(files, ['--version']);
  assert.equal(version.status, 0, version.stderr);
  assert.match(version.stdout, /^snatch \d+\.\d+\.\d+/);
  assert.deepEqual(await readdir(files.cwd), ['snatch']);

  const unconfigured = run(files, []);
  assert.equal(unconfigured.status, 1);
  assert.match(unconfigured.stderr, /snatch setup <email>/);
  const setup = run(files, ['setup', email], password + '\n');
  assert.equal(setup.status, 0, setup.stderr);
  assert.equal(run(files, ['migrate']).status, 0);
  assert.equal((await stat(join(files.cwd, 'data'))).mode & 0o777, 0o700);
  assert.equal((await stat(join(files.cwd, 'data', 'snatch.sqlite'))).mode & 0o777, 0o600);

  const { url, stop } = await start(t, files);
  const reader = (await readdir(files.cwd)).find(name => name.startsWith('snatch-reader-'));
  assert.ok(reader);
  assert.equal((await stat(join(files.cwd, reader))).mode & 0o777, 0o700);
  const page = await fetch(new URL('/reader/item', url), { headers: { accept: 'text/html' } });
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cache-control'), 'no-cache');
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  const html = await page.text();
  assert.match(html, /<title>Snatch<\/title>/);
  const assetPath = html.match(/src="(\/assets\/[^"/]+\.js)"/)?.[1];
  assert.ok(assetPath);
  const asset = await fetch(new URL(assetPath, url), { method: 'HEAD' });
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get('cache-control'), /immutable/);
  assert.match(asset.headers.get('content-type'), /javascript/);
  for (const path of ['/', '/api/health', '/mcp']) {
    assert.equal(await status(url, path, 'untrusted.example.test:' + url.port), 403);
  }
  assert.equal(await status(url, '/api/health', 'localhost:' + url.port), 200);
  assert.equal(await status(url, '/api/health', 'localhost'), 403);

  const me = () => fetch(new URL('/api/auth/me', url));
  assert.deepEqual(await (await me()).json(), { user: null, allowSignup: false });
  const login = await fetch(new URL('/api/auth/login', url), {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: url.origin },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.getSetCookie()[0]?.split(';')[0];
  assert.ok(cookie);
  assert.deepEqual(await login.json(), { user: { email } });

  const article = 'This is a local article fixture for the Snatch reader. '.repeat(25);
  const source = createServer((req, res) => {
    const base = 'http://127.0.0.1:' + source.address().port;
    if (req.url === '/feed') {
      res.writeHead(200, { 'content-type': 'application/rss+xml' });
      res.end('<rss version="2.0"><channel><title>Fixture feed</title><link>' + base + '/</link>' +
        '<description>Local feed</description><item><title>Fixture entry</title><link>' + base + '/entry</link>' +
        '<guid>fixture-entry</guid><description>Entry content</description></item></channel></rss>');
    } else {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(req.url === '/article' ? '<title>Fixture article</title><article><p>' + article + '</p></article>' : '');
    }
  });
  source.listen(0, '127.0.0.1');
  await once(source, 'listening');
  t.after(() => new Promise(resolve => source.close(resolve)));
  const base = 'http://127.0.0.1:' + source.address().port;
  async function api(path, body) {
    const res = await fetch(new URL('/api' + path, url), {
      method: body ? 'POST' : 'GET', headers: { cookie, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    assert.ok(res.ok, path + ' returned ' + res.status);
    return res.json();
  }

  const item = await api('/items', { url: base + '/article' });
  const empty = await api('/items', { url: base + '/empty' });
  assert.equal((await api('/feeds', { url: base + '/feed' })).title, 'Fixture feed');
  const deadline = Date.now() + 10_000;
  while (true) {
    const fetched = await api('/items/' + item.id);
    const failed = await api('/items/' + empty.id);
    const feed = await api('/items?location=feed');
    if (fetched.status === 'ready' && failed.status === 'blocked' && feed.some(entry => entry.title === 'Fixture entry')) {
      assert.ok(fetched.markdown.includes('This is a local article fixture'));
      break;
    }
    assert.ok(Date.now() < deadline, 'Article extraction and RSS should finish without Chromium');
    await delay(100);
  }

  assert.deepEqual(await stop(), [0, null]);
  assert.deepEqual((await readdir(files.cwd)).sort(), ['data', 'snatch']);
  const restarted = await start(t, files);
  const state = await fetch(new URL('/api/auth/me', restarted.url));
  assert.deepEqual(await state.json(), { user: null, allowSignup: false });
  assert.deepEqual(await restarted.stop(), [0, null]);
});

test('standalone rejects a symlinked or shared data directory', async t => {
  const files = await fixture(t);
  const external = join(files.cwd, 'external');
  const data = join(files.cwd, 'data');
  await mkdir(external, { mode: 0o700 });
  await symlink(external, data);
  assert.equal(run(files, ['migrate']).status, 1);
  assert.deepEqual(await readdir(external), []);
  await rm(data);
  await mkdir(data, { mode: 0o755 });
  assert.equal(run(files, ['migrate']).status, 1);
  assert.deepEqual(await readdir(data), []);
});
