import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { after, before, describe, test } from 'node:test';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { fetchResource } from '../src/index.js';
import { transport } from '../src/transport.js';
import { loadRustTransport } from './support/transport-rust.js';

const endpoint = 'ws://127.0.0.1:1/';
const payload = Buffer.from('Synthetic fixture payload. '.repeat(8));
const encodings = new Map([
  ['gzip', gzipSync(payload)], ['x-gzip', gzipSync(payload)],
  ['deflate', deflateSync(payload)], ['br', brotliCompressSync(payload)],
]);
const requests: string[] = [];
let origin: string;
let closed: Promise<unknown>;
const server = createServer((req, res) => {
  const path = req.url ?? '';
  requests.push(path + ':' + (req.headers['if-none-match'] ?? ''));
  if (path === '/redirect' || path === '/cross-origin') {
    res.writeHead(302, { location: path === '/redirect' ? '/feed' : origin.replace('127.0.0.1', 'localhost') + '/feed' }).end();
  } else if (path === '/feed') {
    res.writeHead(304, { etag: '"fixture"', 'content-encoding': 'gzip' }).end();
  } else if (path === '/slow' || path === '/slow-headers') {
    closed = once(res, 'close');
    if (path === '/slow') res.writeHead(200).write('partial');
    server.emit('fixture-request');
  } else if (path === '/encoded') {
    res.writeHead(200, { 'content-encoding': 'deflate' });
    for (let i = 0; i < 8; i++) res.write(deflateSync('tiny'));
    res.end();
  } else if (path === '/bytes') {
    res.end('abcd');
  } else {
    const encoding = path.slice(1);
    res.writeHead(200, { 'content-encoding': encoding }).end(encodings.get(encoding));
  }
});

before(async () => {
  process.env.ALLOW_PRIVATE_FETCH = 'true';
  process.env.BROWSER_URL = endpoint;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address !== 'string');
  origin = 'http://127.0.0.1:' + address.port;
});
after(async () => {
  server.closeAllConnections();
  server.close();
  await once(server, 'close');
});

const url = (path: string) => new URL(path, origin);

test('scopes validators to the exact checked URL and preserves a bodyless 304', async () => {
  requests.length = 0;
  const response = await fetchResource(url('/redirect').href, {
    limit: 256, headersUrl: url('/feed'), headers: { 'If-None-Match': '"fixture"' },
  });
  assert.equal(response.url.href, url('/feed').href);
  assert.equal(response.status, 304);
  assert.equal(response.body.length, 0);
  assert.equal(response.headers.etag, '"fixture"');
  assert.deepEqual(requests, ['/redirect:', '/feed:"fixture"']);
  requests.length = 0;
  const read = transport(AbortSignal.timeout(1000), endpoint);
  await assert.rejects(read(url('/cross-origin'), { sameOrigin: true, limit: 256 }), { message: 'Cross-origin subresource redirect' });
  assert.deepEqual(requests, ['/cross-origin:']);
});

const addon = process.env.SNATCH_TEST_RUST_ADDON;
describe('TypeScript HTTP transport', () => verifyHop((signal, budget) => transport(signal, endpoint, budget)));
describe('Rust Node-API HTTP transport', { skip: addon === undefined }, () => {
  const createHop = loadRustTransport(addon!);
  verifyHop((signal, budget = 16 * 1024 * 1024) => {
    const read = createHop(budget);
    return (url, options) => read(url, [url.hostname], signal, options);
  });

  test('forwards a validator and reads a bodyless 304', async () => {
    requests.length = 0;
    const response = await createHop(256)(url('/feed'), ['127.0.0.1'], AbortSignal.timeout(1000), {
      limit: 256, headers: { 'If-None-Match': '"fixture"' },
    });
    assert.equal(response.status, 304);
    assert.equal(response.body.length, 0);
    assert.equal(response.headers.etag, '"fixture"');
    assert.deepEqual(requests, ['/feed:"fixture"']);
  });
});

function verifyHop(createReader: (signal: AbortSignal, budget?: number) => ReturnType<typeof transport>) {
  test('decodes supported encodings and enforces both wire and decoded limits', async () => {
    const read = createReader(AbortSignal.timeout(3000));
    for (const encoding of encodings.keys()) {
      const response = await read(url('/' + encoding), { limit: payload.length });
      assert.deepEqual(response.body, payload);
    }
    assert.equal((await read(url('/gzip'), { limit: 256, method: 'HEAD' })).body.length, 0);
    await assert.rejects(read(url('/gzip'), { limit: payload.length - 1 }), { message: 'Response too large' });
    await assert.rejects(read(url('/encoded'), { limit: 40 }), { message: 'Encoded response too large' });
  });

  test('shares decoded bytes across concurrent reads and keeps the budget exhausted', async () => {
    const read = createReader(AbortSignal.timeout(3000), 8);
    const responses = await Promise.allSettled(Array.from({ length: 3 }, () => read(url('/bytes'), { limit: 8 })));
    assert.equal(responses.filter((result) => result.status === 'fulfilled').length, 2);
    const rejected = responses.find((result) => result.status === 'rejected');
    assert.match(rejected?.reason.message ?? '', /Ingestion transfer limit exceeded/);
    await assert.rejects(read(url('/bytes'), { limit: 8 }), { message: 'Ingestion transfer limit exceeded' });
  });

  test('abort and deadline close the socket while waiting for headers or body', { timeout: 5000 }, async () => {
    for (const path of ['/slow-headers', '/slow']) {
      const ready = once(server, 'fixture-request');
      const controller = new AbortController();
      const signal = path === '/slow' ? AbortSignal.timeout(500) : controller.signal;
      const read = createReader(signal);
      const result = assert.rejects(read(url(path), { limit: 256 }), () => signal.aborted);
      await ready;
      if (path === '/slow-headers') controller.abort();
      await result;
      await closed;
    }
  });
}
