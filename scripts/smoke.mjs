import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

const port = Number(process.env.SNATCH_SMOKE_PORT ?? '3000');
assert.ok(Number.isInteger(port) && port > 0 && port <= 65535, 'Invalid SNATCH_SMOKE_PORT');
const serverOrigin = 'http://127.0.0.1:' + port;
const paragraph = '這是一篇繁體中文文章，記錄了北海岸一整天的閱讀筆記。'.repeat(15);
let received;
const fixture = createServer(async (request, res) => {
  if (request.url === '/receiver') {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    received = { headers: request.headers, body: Buffer.concat(chunks).toString() };
    res.writeHead(204).end();
    return;
  }
  if (request.url === '/v1/chat/completions') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'The coast at dawn.' } }] }));
    return;
  }
  if (request.url === '/news') {
    res.writeHead(200, { 'content-type': 'text/html' }).end('<link rel="alternate" type="application/rss+xml" href="feed.xml">');
    return;
  }
  if (request.url === '/feed.xml') {
    res.writeHead(200, { 'content-type': 'application/rss+xml; charset=utf-8', etag: '"1"' });
    res.end('<rss version="2.0"><channel><title>Coast</title><link>' + origin + '/</link><description>Coast reports</description><item><guid isPermaLink="false">first</guid><title>海岸潮汐</title><pubDate>Tue, 01 Apr 2025 12:00:00 GMT</pubDate><link>' + origin + '/tide</link><description>清晨觀測</description></item></channel></rss>');
    return;
  }
  if (request.url === '/article.js') {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
    res.end('document.querySelector("article").innerHTML = ' + JSON.stringify('<h1>Reading fixture</h1><p>' + paragraph + '</p>'));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end('<title>Reading fixture</title><article></article><script src="/article.js"></script>');
});
await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + fixture.address().port;
const base = serverOrigin + '/api';
let cookie;
async function api(path, method = 'GET', body) {
  const response = await fetch(base + path, {
    method,
    redirect: 'error',
    headers: { 'Content-Type': 'application/json', ...(cookie && { cookie }) },
    body: body && JSON.stringify(body),
  });
  assert.ok(response.ok, method + ' ' + path + ' returned ' + response.status);
  cookie = response.headers.getSetCookie()[0]?.split(';')[0] ?? cookie;
  const content = await response.text();
  return content && JSON.parse(content);
}
try {
  assert.deepEqual(await api('/health'), { status: 'ok' });
  const reader = await fetch(serverOrigin + '/reader/item', { headers: { Accept: 'text/html' }, redirect: 'error' });
  assert.equal(reader.status, 200);
  const html = await reader.text();
  assert.match(html, /<title>Snatch<\/title>/);
  const assetPath = html.match(/src="(\/assets\/[^"/]+\.js)"/)?.[1];
  assert.ok(assetPath, 'Reader HTML does not reference a built JavaScript asset');
  const asset = await fetch(serverOrigin + assetPath, { redirect: 'error' });
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get('Content-Type') ?? '', /javascript/);
  await asset.body.cancel();

  const email = randomUUID() + '@example.invalid';
  const password = randomUUID();
  await api('/auth/signup', 'POST', {email, password});
  cookie = undefined;
  await api('/auth/login', 'POST', {email, password});
  assert.equal((await api('/auth/me')).user?.email, email);
  const saved = await api('/items', 'POST', {url: origin});
  let item;
  for (let i = 0; i < 90; i++) {
    item = await api('/items/' + saved.id);
    if (item.status !== 'pending') break;
    await delay(500);
  }
  assert.equal(item.status, 'ready');
  assert.ok(item.html.includes(paragraph));
  assert.ok(item.markdown.includes(paragraph));
  await api('/items/' + item.id, 'PATCH', {location:'later', progress:0.5, tags:['coast']});
  const matches = await api('/items?' + new URLSearchParams({location:'later', q:'fixture', tag:'coast'}));
  assert.deepEqual(await api('/items?' + new URLSearchParams({ location: 'later', q: '北海岸' })), []);
  assert.ok(matches.some(match => match.id === item.id));
  assert.equal((await api('/items/' + item.id)).progress, 0.5);
  const feed = await api('/feeds', 'POST', { url: origin + '/news' });
  assert.equal(feed.address, origin + '/feed.xml');
  assert.equal(feed.title, 'Coast');
  let entries = [];
  for (let i = 0; i < 60; i++) {
    entries = await api('/items?' + new URLSearchParams({ location: 'feed', q: '潮汐' }));
    if (entries.length) break;
    await delay(500);
  }
  assert.equal(entries.length, 1);
  const entry = entries[0];
  assert.equal(entry.kind, 'rss');
  assert.equal(entry.publishedAt, '2025-04-01T12:00:00.000Z');
  const inbox = '/items?location=inbox&sort=oldest';
  assert.ok((await api(inbox)).some(row => row.id === entry.id));
  assert.equal((await api('/items/' + entry.id)).isRead, false);
  assert.deepEqual(await api('/items/mark-all-read', 'POST', { sourceId: feed.id }), { updatedCount: 1 });
  assert.deepEqual(await api('/items/mark-all-read', 'POST', { location: 'feed' }), { updatedCount: 0 });
  assert.ok(!(await api(inbox)).some(row => row.id === entry.id));
  assert.ok((await api('/items?location=feed')).some(row => row.id === entry.id));
  const syntheticKey = randomUUID();
  await api('/ai/config', 'PUT', { baseUrl: origin + '/v1', apiKey: syntheticKey, chatModel: 'fixture', autoTag: false, autoSummarize: false });
  const config = await api('/ai/config');
  assert.equal(config.keyConfigured, true);
  assert.ok(!JSON.stringify(config).includes(syntheticKey));
  assert.equal((await api('/ai/items/' + item.id + '/summary', 'POST', {})).summary, 'The coast at dawn.');
  const target = await api('/outbound/targets', 'POST', { url: origin + '/receiver', events: ['item.archived'], enabled: true });
  await api('/items/' + item.id, 'PATCH', { location: 'archive' });
  for (let i = 0; i < 60 && !received; i++) await delay(500);
  assert.ok(received);
  const headers = received.headers;
  const signed = [headers['x-snatch-delivery'], headers['x-snatch-timestamp'], headers['x-snatch-event'], received.body].join('.');
  assert.equal(headers['x-snatch-signature'], 'sha256=' + createHmac('sha256', target.secret).update(signed).digest('hex'));
  assert.equal(JSON.parse(received.body).id, item.id);
  const pat = await api('/tokens', 'POST', { name: 'smoke', scope: 'read_only' });
  const response = await fetch(serverOrigin + '/mcp', {
    redirect: 'error',
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer ' + pat.token },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  assert.equal(response.status, 200);
  const wire = await response.text();
  const message = response.headers.get('Content-Type')?.includes('text/event-stream')
    ? wire.split(String.fromCharCode(10)).find(line => line.startsWith('data:'))?.slice(5) : wire;
  assert.equal(JSON.parse(message).result.tools.length, 10);
  console.log('Passed Reader assets, article ingestion, feed polling, BYOK, MCP and signed webhook delivery.');
} finally {
  fixture.close();
}
