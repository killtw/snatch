import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test, { type TestContext } from 'node:test';
import { gunzipSync, inflateSync } from 'node:zlib';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { createApp } from '../src/app.js';
import { Database } from '../src/db.js';
import { createHttpApp } from '../src/http.js';

const page = '<!doctype html><title>Snatch</title><main>' + 'Snatch '.repeat(300) + '</main>';
const script = 'console.log("Snatch");\n'.repeat(100);
const assetPath = '/assets/index-B6v_U-0b.js';
const apiBody = { message: 'Example '.repeat(300) };

async function readerRoot(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'snatch-http-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'assets'));
  await Promise.all([
    writeFile(join(root, 'index.html'), page),
    writeFile(join(root, 'assets', 'index-B6v_U-0b.js'), script),
    writeFile(join(root, 'assets', 'plain.js'), script),
  ]);

  return root;
}

async function fixture(t: TestContext) {
  const root = await readerRoot(t);
  const api = new Hono();
  api.get('/api/example', (c) => {
    c.header('Cache-Control', 'no-store');
    return c.json(apiBody);
  });
  api.all('/api/*', (c) => c.json({ error: 'API endpoint not found' }, 404));
  return createHttpApp(api, root);
}

test('compresses API JSON when the client accepts gzip and preserves no-store', async (t) => {
  const app = await fixture(t);
  const compressed = await app.request('/api/example', { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(compressed.status, 200);
  assert.equal(compressed.headers.get('Content-Encoding'), 'gzip');
  assert.equal(compressed.headers.get('Vary'), 'Accept-Encoding');
  assert.equal(compressed.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(JSON.parse(gunzipSync(Buffer.from(await compressed.arrayBuffer())).toString()), apiBody);

  const identity = await app.request('/api/example', { headers: { 'Accept-Encoding': 'gzip;q=0' } });
  assert.equal(identity.headers.get('Content-Encoding'), null);
  assert.equal(identity.headers.get('Vary'), 'Accept-Encoding');
  assert.deepEqual(await identity.json(), apiBody);
});

test('uses immutable caching for Vite assets with hashes and supports gzip', async (t) => {
  const app = await fixture(t);
  const response = await app.request(assetPath, { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'public, max-age=31536000, immutable');
  assert.equal(response.headers.get('Content-Encoding'), 'gzip');
  assert.equal(response.headers.get('Vary'), 'Accept-Encoding');
  assert.equal(gunzipSync(Buffer.from(await response.arrayBuffer())).toString(), script);

  const unhashed = await app.request('/assets/plain.js');
  assert.equal(unhashed.headers.get('Cache-Control'), null);
  assert.equal(await unhashed.text(), script);
});

test('preserves static byte ranges when the client accepts gzip', async (t) => {
  const app = await fixture(t);
  const response = await app.request(assetPath, { headers: { 'Accept-Encoding': 'gzip', Range: 'bytes=0-1499' } });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('Content-Encoding'), null);
  assert.equal(response.headers.get('Content-Range'), 'bytes 0-1499/' + script.length);
  assert.equal(await response.text(), script.slice(0, 1500));
});

test('uses no-cache for index.html and HTML fallbacks, including missing hashed assets', async (t) => {
  const app = await fixture(t);
  for (const path of ['/', '/index.html', '/reader/item', '/assets/missing-B6v_U-0b.js']) {
    const response = await app.request(path, { headers: { Accept: 'text/html' } });
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.get('Cache-Control'), 'no-cache', path);
    assert.equal(await response.text(), page, path);
  }

  const compressed = await app.request('/reader/item', { headers: { Accept: 'text/html', 'Accept-Encoding': 'gzip' } });
  assert.equal(compressed.headers.get('Vary'), 'Accept, Accept-Encoding');
  assert.equal(compressed.headers.get('Content-Encoding'), 'gzip');
  assert.equal(gunzipSync(Buffer.from(await compressed.arrayBuffer())).toString(), page);

  const missing = await app.request('/assets/missing-B6v_U-0b.js');
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('Cache-Control'), null);
  assert.match(missing.headers.get('Vary') ?? '', /\bAccept\b/);

  const apiMissing = await app.request('/api/missing', { headers: { Accept: 'text/html' } });
  assert.equal(apiMissing.status, 404);
  assert.deepEqual(await apiMissing.json(), { error: 'API endpoint not found' });
});

const rustBinary = process.env.SNATCH_RUST_API_BINARY;

type RequestOptions = { method?: string; headers?: Record<string, string> };
type HttpResponse = { status: number | undefined; headers: Headers; body: string };

function getResponse(port: number, path: string, options: RequestOptions = {}) {
  return new Promise<HttpResponse>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, agent: false, ...options }, async (res) => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk as Buffer);
        const raw = Buffer.concat(chunks);
        const encoding = res.headers['content-encoding'];
        const body = raw.length === 0 ? raw : encoding === 'gzip' ? gunzipSync(raw) : encoding === 'deflate' ? inflateSync(raw) : raw;
        const headers = new Headers();
        for (const [name, values] of Object.entries(res.headersDistinct)) {
          for (const value of values ?? []) headers.append(name, value);
        }
        resolve({ status: res.statusCode, headers, body: body.toString() });
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
    req.end();
  });
}

function startRust(t: TestContext, root: string, port = 0) {
  assert.ok(rustBinary);
  const child = spawn(rustBinary, [], {
    env: { SNATCH_WEB_ROOT: root, SNATCH_RUST_API_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
    signal: t.signal,
  });
  child.on('error', () => {});
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill('SIGKILL');
    await closed;
  });
  return { child, closed };
}

async function startRustListener(t: TestContext, root: string) {
  const { child, closed } = startRust(t, root);
  const output = createInterface({ input: child.stdout });
  const [line] = await Promise.race([
    once(output, 'line'),
    closed.then(([code, signal]) => { throw new Error('Rust API exited before startup: ' + (code ?? signal)); }),
  ]);
  const port = Number(String(line).match(/http:\/\/127\.0\.0\.1:(\d+)$/)?.[1]);
  assert.ok(port > 0);
  return { child, closed, port };
}

test('Rust and Node agree on health and Reader HTTP behavior', { skip: !rustBinary, timeout: 10_000 }, async (t) => {
  const root = await readerRoot(t);
  const db = new Database(':memory:');
  t.after(() => db.end());
  const app = createHttpApp(createApp(db, { singleUser: false, allowSignup: false, autoLogin: false }), root);
  const node = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  t.after(() => new Promise<void>((resolve, reject) => node.close(error => error ? reject(error) : resolve())));
  await once(node, 'listening');
  const address = node.address();
  assert.ok(address && typeof address === 'object');
  const rust = await startRustListener(t, root);
  const html = { Accept: 'text/html' };
  const cases: Array<[string, RequestOptions?]> = [
    ['/api/health?probe=1'],
    ['/api/health', { method: 'HEAD' }],
    ['/api/health', { headers: { 'Accept-Encoding': 'gzip' } }],
    ['/api/missing', { headers: html }],
    ['/api/health', { method: 'POST', headers: { 'Sec-Fetch-Site': 'cross-site' } }],
    ['/api/missing', { method: 'POST', headers: { Origin: 'https://reader.invalid' } }],
    ['/', { headers: html }],
    ['/index.html', { method: 'HEAD', headers: { 'Accept-Encoding': 'gzip' } }],
    ['/reader/item', { headers: { ...html, 'Accept-Encoding': 'gzip' } }],
    ['/assets/missing-B6v_U-0b.js', { headers: html }],
    ['/assets/missing-B6v_U-0b.js'],
    [assetPath, { headers: { 'Accept-Encoding': 'gzip' } }],
    [assetPath, { headers: { 'Accept-Encoding': 'deflate' } }],
    [assetPath, { headers: { 'Accept-Encoding': 'gzip;q=0' } }],
    [assetPath, { headers: { 'Accept-Encoding': 'gzip', Range: 'bytes=0-1499' } }],
    ['/assets/plain.js'],
  ];
  const compared = ['content-type', 'cache-control', 'vary', 'content-encoding', 'content-range', 'accept-ranges'];
  const select = (response: HttpResponse) => ({
    status: response.status,
    body: response.body,
    headers: compared.map(name => {
      const value = response.headers.get(name);
      return [name, name === 'vary' || name === 'content-type' ? value?.toLowerCase() ?? null : value];
    }),
  });
  for (const [path, options] of cases) {
    const [actual, expected]: [HttpResponse, HttpResponse] = await Promise.all([
      getResponse(rust.port, path, options), getResponse(address.port, path, options),
    ]);
    assert.deepEqual(select(actual), select(expected), JSON.stringify([path, options]));
    assert.equal(actual.headers.get('x-content-type-options'), 'nosniff');
  }
});

test('Rust reserves API and MCP paths and confines Reader files to its root', { skip: !rustBinary, timeout: 10_000 }, async (t) => {
  const root = await readerRoot(t);
  const outside = await mkdtemp(join(tmpdir(), 'snatch-http-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, 'example.txt'), 'outside fixture');
  await symlink(join(outside, 'example.txt'), join(root, 'outside.txt'));
  await mkdir(join(root, 'api'));
  await writeFile(join(root, 'api', 'index.html'), page);
  await writeFile(join(root, 'mcp'), page);
  const { port } = await startRustListener(t, root);
  const html = { Accept: 'text/html' };
  for (const path of ['/api', '/api/', '/api/index.html', '/%61pi/index.html']) {
    const res = await getResponse(port, path, { headers: html });
    assert.equal(res.status, 404, path);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(JSON.parse(res.body), { error: 'API endpoint not found' });
  }
  for (const path of ['/mcp', '/mcp/', '/mcp/missing']) {
    const res = await getResponse(port, path, { method: 'POST', headers: html });
    assert.equal(res.status, 501);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(JSON.parse(res.body), {
      jsonrpc: '2.0', id: null, error: { code: -32000, message: 'MCP is not implemented in the Rust API' },
    });
  }
  for (const path of ['/outside.txt', '/../index.html', '/%2e%2e/index.html']) {
    assert.equal((await getResponse(port, path)).status, 404, path);
  }
  assert.equal((await getResponse(port, '/apiculture', { headers: html })).body, page);
  assert.equal((await getResponse(port, '/mcp-reader', { headers: html })).body, page);
  assert.equal((await getResponse(port, '/reader/item', { method: 'POST', headers: html })).status, 404);
});

test('Rust exits cleanly on SIGTERM and SIGINT and fails an occupied bind', { skip: !rustBinary, timeout: 10_000 }, async (t) => {
  const root = await readerRoot(t);
  const first = await startRustListener(t, root);
  const collision = startRust(t, root, first.port);
  const [code, signal] = await collision.closed;
  assert.ok(typeof code === 'number' && code !== 0);
  assert.equal(signal, null);

  for (const [server, stop] of [[first, 'SIGTERM'], [await startRustListener(t, root), 'SIGINT']] as const) {
    assert.equal((await getResponse(server.port, '/api/health')).status, 200);
    assert.ok(server.child.kill(stop));
    assert.deepEqual(await server.closed, [0, null]);
    await assert.rejects(getResponse(server.port, '/api/health'), { code: 'ECONNREFUSED' });
  }
});
