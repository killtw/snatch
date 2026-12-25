import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { Hono } from 'hono';
import { createHttpApp } from '../src/http.js';

const page = '<!doctype html><title>Snatch</title><main>' + 'Snatch '.repeat(300) + '</main>';
const script = 'console.log("Snatch");\n'.repeat(100);
const assetPath = '/assets/index-B6v_U-0b.js';
const apiBody = { message: 'Example '.repeat(300) };

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'snatch-http-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'assets'));
  await Promise.all([
    writeFile(join(root, 'index.html'), page),
    writeFile(join(root, 'assets', 'index-B6v_U-0b.js'), script),
    writeFile(join(root, 'assets', 'plain.js'), script),
  ]);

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
