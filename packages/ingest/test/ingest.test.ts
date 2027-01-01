import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { RequestListener } from 'node:http';
import { after, before, describe, test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { fetchResource, ingest } from '../src/index.js';
import { documentLimit } from '../src/transport.js';
import { loadRustExtractor } from './support/article-rust.js';

const paragraph = 'The observatory publishes practical guidance for readers, including notes about its telescope, the seasonal sky, and how to make the most of a clear night. ';
const article = (title: string, extra = '') => '<!doctype html><title>' + title + '</title><main><article><p>'
  + paragraph.repeat(4) + '</p>' + extra + '</article></main>';
const browserEndpoint = process.env.SNATCH_TEST_BROWSER_URL;
const chineseTitle = '海岸觀測紀錄';
const chineseText = '研究團隊清晨在海岸記錄風向、水溫與潮汐。';
let origin: string;
const requests: Array<{ path: string; host: string | undefined }> = [];

const fixture: RequestListener = (req, res) => {
  requests.push({ path: req.url ?? '', host: req.headers.host });
  switch (req.url) {
    case '/stories/coast':
      res.writeHead(200, { 'content-type': 'text/html' }).end(
        '<!doctype html><meta charset="utf-8"><title>' + chineseTitle + '</title>'
        + '<base href="https://ignored.invalid/"><article><p>' + chineseText.repeat(32) + '</p>'
        + '<p><a href="../map#coast">地圖</a><a href="https://reader@filtered.invalid/">移除網址</a></p>'
        + '<figure><img src="/coast.png" alt="海岸"><figcaption>海岸照片</figcaption></figure>'
        + '<table><tr><th>測站</th><th>水溫</th></tr><tr><td>北岸</td><td>攝氏二十度</td></tr></table>'
        + '<pre><code>~~~\n&lt;record&gt;\n  觀測值</code></pre><iframe>不顯示內容</iframe></article>',
      );
      return;
    case '/legacy':
      res.writeHead(200, { 'content-type': 'application/xhtml+xml; charset="windows-1252"' })
        .end(Buffer.from(article('Café observatory'), 'latin1'));
      return;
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
  verifyGuide(result);
  assert(!requests.some(({ path }) => path === '/telescope.png'));
});

function verifyGuide(result: { html: string; markdown: string }) {
  assert(result.html.includes('href="' + origin + '/schedule"'));
  assert(result.html.includes('src="' + origin + '/telescope.png"'));
  assert(result.html.includes('referrerpolicy="no-referrer"'));
  assert.doesNotMatch(result.html, /srcset|onerror|javascript:|<script|<span>/);
  assert(result.markdown.includes('[Schedule](' + origin + '/schedule)'));
  assert(result.markdown.includes('![Telescope](' + origin + '/telescope.png)'));
  assert.match(result.markdown, /&lt;span&gt;literal text&lt;\/span&gt;|\\<span>literal text\\<\/span>/);
  assert.doesNotMatch(result.markdown, /javascript:|<script|(?<!\\)<span>/);
}

test('keeps metadata after a short page and refuses a decompressed body over the limit', async () => {
  configure(true);
  assert.deepEqual(await ingest(origin + '/short', false), {
    status: 'blocked', title: 'Metadata title', html: '', markdown: '',
  });
  assert.equal((await ingest(origin + '/too-large', false)).status, 'blocked');
});

test('preserves Chinese title, body, images, table cells and literal code', async () => {
  configure(true);
  const result = await ingest(origin + '/stories/coast', false);
  assert.equal(result.status, 'ready');
  assert.equal(result.title, chineseTitle);
  verifyCoast(result);
  assert.deepEqual(requests.map(({ path }) => path), ['/stories/coast']);
});

function verifyCoast(result: { html: string; markdown: string }) {
  for (const output of [result.html, result.markdown]) {
    for (const value of [chineseText, origin + '/map#coast', origin + '/coast.png', '攝氏二十度', '觀測值']) {
      assert(output.includes(value));
    }
    assert.doesNotMatch(output, /ignored\.invalid|filtered\.invalid|不顯示內容|<iframe/);
  }
  assert.match(result.html, /<table[ >]/);
  assert.match(result.html, /<pre><code>/);
  assert.match(result.markdown, /~~~~\n~~~\n<record>\n  觀測值\n~~~~/);
}

test('honors an HTTP charset on a legacy XHTML response', async () => {
  configure(true);
  const result = await ingest(origin + '/legacy', false);
  assert.equal(result.status, 'ready');
  assert.equal(result.title, 'Café observatory');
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

const addon = process.env.SNATCH_TEST_RUST_ADDON;
describe('Rust Node-API article extractor', { skip: addon === undefined }, () => {
  const extract = loadRustExtractor(addon!);
  async function extractFixture(path: string) {
    configure(true);
    const response = await fetchResource(origin + path, { limit: documentLimit });
    return extract(response.body, response.url, response.headers['content-type']);
  }

  test('extracts safe HTML and Markdown using the final URL', async () => {
    const result = await extractFixture('/redirect');
    assert.equal(result.title, 'Observatory guide');
    assert(result.content);
    verifyGuide(result.content);
  });

  test('preserves Chinese content and honors a legacy HTTP charset', async () => {
    const result = await extractFixture('/stories/coast');
    assert.equal(result.title, chineseTitle);
    assert(result.content);
    verifyCoast(result.content);
    assert.equal((await extractFixture('/legacy')).title, 'Café observatory');
  });

  test('keeps the title without extracting a short page', async () => {
    assert.deepEqual(await extractFixture('/short'), { title: 'Metadata title' });
  });
});
