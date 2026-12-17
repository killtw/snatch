import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { RequestListener } from 'node:http';
import { after, before, test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { ingest } from '../src/index.js';

const paragraph = 'The observatory publishes practical guidance for readers, including notes about its telescope, the seasonal sky, and how to make the most of a clear night. ';
const article = (title: string, extra = '') => '<!doctype html><title>' + title + '</title><main><article><p>'
  + paragraph.repeat(4) + '</p>' + extra + '</article></main>';
const browserEndpoint = process.env.SNATCH_TEST_BROWSER_URL;
let origin: string;
const requests: Array<{ path: string; host: string | undefined }> = [];

const fixture: RequestListener = (req, res) => {
  requests.push({ path: req.url ?? '', host: req.headers.host });
  switch (req.url) {
    case '/redirect':
      res.writeHead(302, { location: '/stories/guide' }).end();
      return;
    case '/stories/guide': {
      const html = article('Observatory guide', '<p><a href="../schedule">Schedule</a> '
        + '<a href="javascript:void(0)">Unsafe link</a> &lt;span&gt;literal text&lt;/span&gt;</p>'
        + '<img src="/telescope.png" srcset="/other.png 2x" alt="Telescope" onerror="void(0)">'
        + '<script>document.title = "Wrong title"</script>');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip' }).end(gzipSync(html));
      return;
    }
    case '/too-large':
      res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' })
        .end(gzipSync('<p>' + 'A'.repeat(5 * 1024 * 1024) + '</p>'));
      return;
    case '/short':
      res.writeHead(200, { 'content-type': 'text/html' }).end('<title>Metadata title</title><p>Short.</p>');
      return;
    case '/service-redirect':
      res.writeHead(302, { location: 'http://app./' }).end();
      return;
    case '/browser-redirect':
      res.writeHead(302, { location: origin + '/dynamic' }).end();
      return;
    case '/dynamic':
      res.writeHead(200, { 'content-type': 'text/html' })
        .end('<title>Loading</title><main></main><img src="/telescope.png"><script src="/script-redirect"></script>');
      return;
    case '/script-redirect':
      res.writeHead(302, { location: '/script.js' }).end();
      return;
    case '/script.js':
      res.writeHead(200, { 'content-type': 'text/javascript' }).end(
        'document.title = "Rendered article";'
        + 'document.querySelector("main").innerHTML = "<article><p>' + paragraph.repeat(4) + '</p></article>";'
        + 'new WebSocket("ws://" + location.host + "/ws");',
      );
      return;
    default:
      res.writeHead(404).end();
  }
};

const server = createServer(fixture);
server.on('upgrade', (req, socket) => {
  requests.push({ path: req.url ?? '', host: req.headers.host });
  socket.destroy();
});

before(async () => {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject).listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert(address && typeof address !== 'string');
  origin = 'http://127.0.0.1:' + address.port;
});
after(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
});

function configure(allowPrivate: boolean, endpoint?: string) {
  process.env.ALLOW_PRIVATE_FETCH = String(allowPrivate);
  process.env.BROWSER_URL = endpoint ?? 'ws://127.0.0.1:1/';
  requests.length = 0;
}

test('blocks a loopback destination in both modes before any HTTP request', async () => {
  configure(false);
  for (const browserOnly of [false, true]) {
    assert.deepEqual(await ingest(origin + '/stories/guide', browserOnly),
      { status: 'blocked', title: '127.0.0.1', html: '', markdown: '' });
  }
  assert.deepEqual(requests, []);
});

test('rejects unsupported protocols, URL credentials and internal service names', async () => {
  configure(true);
  for (const url of ['file:///article', origin.replace('://', '://reader@'), 'http://app./', 'http://browser/', 'http://postgres/']) {
    assert.equal((await ingest(url, false)).status, 'blocked');
  }
  assert.deepEqual(requests, []);
});

test('resolves a named loopback host before connecting and preserves the original Host', async () => {
  const host = 'localhost:' + new URL(origin).port;
  configure(false);
  assert.equal((await ingest('http://' + host + '/redirect', false)).status, 'blocked');
  assert.deepEqual(requests, []);
  configure(true);
  const result = await ingest('http://' + host + '/redirect', false);
  assert.equal(result.status, 'ready');
  assert.equal(result.title, 'Observatory guide');
  assert.deepEqual(requests, [{ path: '/redirect', host }, { path: '/stories/guide', host }]);
});

test('extracts gzip HTML, resolves relative image and link URLs, and removes active content', async () => {
  configure(true);
  const result = await ingest(origin + '/redirect', false);
  assert.equal(result.status, 'ready');
  assert.equal(result.title, 'Observatory guide');
  assert(result.html.includes('href="' + origin + '/schedule"'));
  assert(result.html.includes('src="' + origin + '/telescope.png"'));
  assert(result.html.includes('referrerpolicy="no-referrer"'));
  assert.doesNotMatch(result.html, /srcset|onerror|javascript:|<script|<span>/);
  assert(result.markdown.includes('[Schedule](' + origin + '/schedule)'));
  assert(result.markdown.includes('![Telescope](' + origin + '/telescope.png)'));
  assert(result.markdown.includes('&lt;span&gt;literal text&lt;/span&gt;'));
  assert.doesNotMatch(result.markdown, /javascript:|<script|<span>/);
  assert(!requests.some(({ path }) => path === '/telescope.png'));
});

test('keeps metadata after a short page and refuses a decompressed body over the limit', async () => {
  configure(true);
  assert.deepEqual(await ingest(origin + '/short', false), {
    status: 'blocked', title: 'Metadata title', html: '', markdown: '',
  });
  assert.equal((await ingest(origin + '/too-large', false)).status, 'blocked');
});

test('checks HTTP redirects against the internal service policy even with private fetch enabled', async () => {
  configure(true);
  assert.equal((await ingest(origin + '/service-redirect', false)).status, 'blocked');
  assert.deepEqual(requests.map(({ path }) => path), ['/service-redirect']);
});

test('renders short pages with Chromium and retrieves redirects and scripts through the app', {
  skip: !browserEndpoint,
}, async () => {
  for (const browserOnly of [false, true]) {
    configure(true, browserEndpoint);
    const result = await ingest(origin + '/browser-redirect', browserOnly);
    assert.equal(result.status, 'ready');
    assert.equal(result.title, 'Rendered article');
    assert.match(result.html, /observatory publishes practical guidance/);
    const expected = browserOnly ? ['/browser-redirect', '/dynamic', '/script-redirect', '/script.js']
      : ['/browser-redirect', '/dynamic', '/browser-redirect', '/dynamic', '/script-redirect', '/script.js'];
    assert.deepEqual(requests.map(({ path }) => path), expected);
  }
});
