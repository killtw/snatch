import { createServer } from 'node:http';
import { once } from 'node:events';

export const feedCount = 120;
export const dynamicCount = 12;
export const concurrency = 8;
export const readRounds = 15;
export const rssTitle = number => 'Coastal report ' + number;
export const marker = path => 'Benchmark body for ' + path;
const etag = '"benchmark-v1"';
const modified = 'Tue, 01 Apr 2025 12:00:00 GMT';
const paragraph = 'At sunrise, researchers on the coast recorded wind, tides, and ocean temperatures. '.repeat(12);
const article = path => '<article><h1>' + marker(path) + '</h1><p>' + paragraph + '</p><p>' + paragraph + '</p></article>';

export async function startFixture({ multiHost = false, feedDelayMs = 0, articleDelayMs = 0 } = {}) {
  let activeArticles = 0;
  let peakArticles = 0;
  const requests = new Map();
  const active = new Map();
  const peakByHost = new Map();
  let activeFeeds = 0;
  let peakFeeds = 0;
  function record(path, status, conditional = false) {
    const log = requests.get(path) ?? [];
    log.push({ status, conditional });
    requests.set(path, log);
  }
  function respond(req, res) {
    const path = req.url;
    const feed = /^\/feeds\/(\d+)\.xml$/.exec(path);
    if (feed && Number(feed[1]) < feedCount) {
      const number = Number(feed[1]);
      const conditional = req.headers['if-none-match'] === etag && req.headers['if-modified-since'] === modified;
      const status = conditional ? 304 : 200;
      const host = new URL('http://' + req.headers.host).hostname;
      const hostActive = (active.get(host) ?? 0) + 1;
      active.set(host, hostActive);
      peakByHost.set(host, Math.max(peakByHost.get(host) ?? 0, hostActive));
      peakFeeds = Math.max(peakFeeds, ++activeFeeds);
      const send = () => {
        record(path, status, conditional);
        res.writeHead(status, { 'content-type': 'application/rss+xml', etag, 'last-modified': modified });
        res.end(conditional ? undefined : '<rss version="2.0"><channel><title>' + rssTitle(number) + '</title><link>' + origin +
          '</link><description>Coastal reports</description><item><guid isPermaLink="false">report-' + number +
          '</guid><title>' + rssTitle(number) + '</title><link>' + origin + '/static/' + number +
          '</link><pubDate>' + modified + '</pubDate><description>Synthetic RSS excerpt.</description></item></channel></rss>');
      };
      const timer = feedDelayMs ? setTimeout(send, feedDelayMs) : undefined;
      function complete() {
        res.off('close', complete);
        res.off('finish', complete);
        clearTimeout(timer);
        active.set(host, active.get(host) - 1);
        activeFeeds--;
      }
      res.once('close', complete);
      res.once('finish', complete);
      if (!timer) send();
      return;
    }
    if (/^\/static\/\d+$/.test(path)) {
      record(path, 200);
      peakArticles = Math.max(peakArticles, ++activeArticles);
      res.once('close', () => activeArticles--);
      const send = () => res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        .end('<title>Static report</title>' + article(path));
      if (articleDelayMs) setTimeout(send, articleDelayMs);
      else send();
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
  }
  const fixture = createServer(respond).listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const port = fixture.address().port;
  const ipv6 = multiHost ? createServer(respond).listen(port, '::1') : undefined;
  if (ipv6) {
    try { await once(ipv6, 'listening'); } catch (error) {
      fixture.close();
      throw error;
    }
  }
  const origin = 'http://127.0.0.1:' + port;
  const hosts = multiHost ? ['127.0.0.1', 'localhost', '[::1]'] : ['127.0.0.1'];
  return {
    origin, requests,
    get peakArticles() { return peakArticles; },
    feedUrl(number, path) {
      return 'http://' + hosts[Math.floor(number / (feedCount / hosts.length))] + ':' + port + path;
    },
    feedPeaks() { return { global: peakFeeds, byHost: Object.fromEntries(peakByHost) }; },
    resetFeedPeaks() {
      if (activeFeeds) throw new Error('Cannot reset concurrency while feed requests are active');
      peakFeeds = 0;
      peakByHost.clear();
    },
    close() {
      return Promise.all([fixture, ipv6].filter(Boolean).map(server => new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
      })));
    },
  };
}
