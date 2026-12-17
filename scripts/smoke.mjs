import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

const paragraph = '這是一篇繁體中文文章，記錄了北海岸一整天的閱讀筆記。'.repeat(15);
const fixture = createServer((request, res) => {
  if (request.url === '/feed.xml') {
    res.writeHead(200, { 'content-type': 'application/rss+xml; charset=utf-8', etag: '"1"' });
    res.end('<rss version="2.0"><channel><title>Coast</title><link>https://example.org/</link><description>Coast reports</description><item><guid isPermaLink="false">first</guid><title>海岸潮汐</title><link>https://example.org/tide</link><description>清晨觀測</description></item></channel></rss>');
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end('<title>Reading fixture</title><article></article><script>document.querySelector("article").innerHTML = ' + JSON.stringify('<h1>Reading fixture</h1><p>' + paragraph + '</p>') + '</script>');
});
await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:3000/api';
let cookie;
async function api(path, method = 'GET', body) {
  const response = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie && { cookie }) },
    body: body && JSON.stringify(body),
  });
  assert.ok(response.ok, method + ' ' + path + ' returned ' + response.status);
  cookie = response.headers.getSetCookie()[0]?.split(';')[0] ?? cookie;
  const content = await response.text();
  return content && JSON.parse(content);
}
try {
  const email = randomUUID() + '@example.invalid';
  const password = randomUUID();
  await api('/auth/signup', 'POST', {email, password});
  await api('/auth/login', 'POST', {email, password});
  const saved = await api('/items', 'POST', {url: 'http://127.0.0.1:' + fixture.address().port});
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
  const matches = await api('/items?' + new URLSearchParams({location:'later', q:'海岸', tag:'coast'}));
  assert.ok(matches.some(match => match.id === item.id));
  assert.equal((await api('/items/' + item.id)).progress, 0.5);
  await api('/feeds', 'POST', { url: 'http://127.0.0.1:' + fixture.address().port + '/feed.xml' });
  let entries = [];
  for (let i = 0; i < 60; i++) {
    entries = await api('/items?' + new URLSearchParams({ location: 'feed', q: '潮汐' }));
    if (entries.length) break;
    await delay(500);
  }
  assert.equal(entries.length, 1);
  assert.equal(entries[0].kind, 'rss');
  console.log('Passed browser fallback, RSS polling, CJK search, triage, tags and progress.');
} finally {
  fixture.close();
}
