import { createServer } from 'node:http';
import { once } from 'node:events';

export const feedCount = 120;
export const dynamicCount = 12;
export const rssTitle = number => 'Coastal report ' + number;
export const marker = path => 'Benchmark body for ' + path;
const etag = '"benchmark-v1"';
const modified = 'Tue, 01 Apr 2025 12:00:00 GMT';
const paragraph = 'At sunrise, researchers on the coast recorded wind, tides, and ocean temperatures. '.repeat(12);
const article = path => '<article><h1>' + marker(path) + '</h1><p>' + paragraph + '</p><p>' + paragraph + '</p></article>';

export async function startFixture() {
  const requests = new Map();
  function record(path, status, conditional = false) {
    const log = requests.get(path) ?? [];
    log.push({ status, conditional });
    requests.set(path, log);
  }
  const fixture = createServer((req, res) => {
    const path = req.url;
    const feed = /^\/feeds\/(\d+)\.xml$/.exec(path);
    if (feed && Number(feed[1]) < feedCount) {
      const number = Number(feed[1]);
      const conditional = req.headers['if-none-match'] === etag && req.headers['if-modified-since'] === modified;
      const status = conditional ? 304 : 200;
      record(path, status, conditional);
      res.writeHead(status, { 'content-type': 'application/rss+xml', etag, 'last-modified': modified });
      res.end(conditional ? undefined : '<rss version="2.0"><channel><title>' + rssTitle(number) + '</title><link>' + origin +
        '</link><description>Coastal reports</description><item><guid isPermaLink="false">report-' + number +
        '</guid><title>' + rssTitle(number) + '</title><link>' + origin + '/static/' + number +
        '</link><pubDate>' + modified + '</pubDate><description>Synthetic RSS excerpt.</description></item></channel></rss>');
      return;
    }
    if (/^\/static\/\d+$/.test(path)) {
      record(path, 200);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<title>Static report</title>' + article(path));
      return;
    }
    if (/^\/dynamic\/\d+$/.test(path)) {
      record(path, 200);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        .end('<title>Dynamic report</title><main></main><script defer src="' + path + '.js"></script>');
      return;
    }
    if (/^\/dynamic\/\d+\.js$/.test(path)) {
      record(path, 200);
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
        .end('document.querySelector("main").innerHTML = ' + JSON.stringify(article(path.slice(0, -3))) + ';');
      return;
    }
    record(path, 404);
    res.writeHead(404).end();
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const origin = 'http://127.0.0.1:' + fixture.address().port;
  return {
    origin, requests,
    close() {
      return new Promise(resolve => {
        fixture.close(resolve);
        fixture.closeAllConnections();
      });
    },
  };
}
