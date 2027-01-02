import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { copyFile, mkdir, readdir, symlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { gunzipSync, inflateSync } from 'node:zlib';
import { fixture, page, writable } from './rust-api-fixture.mjs';

function getResponse(port, path, { body, ...options } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', port, path, agent: false, signal: AbortSignal.timeout(5_000), ...options,
    }, async (res) => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve({ status: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks) });
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
    req.end(body);
  });
}

function json(response, status) {
  assert.equal(response.status, status, response.bytes.toString().slice(0, 200));
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.match(response.headers['content-type'], /^application\/json\b/);
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  return JSON.parse(response.bytes);
}

test('Rust reserves API and MCP paths and confines Reader files to its root', { timeout: 15_000 }, async (t) => {
  const { root, storage: outside, start } = await fixture(t);
  await writeFile(join(outside, 'example.txt'), 'outside fixture');
  await symlink(join(outside, 'example.txt'), join(root, 'outside.txt'));
  await mkdir(join(root, 'api'));
  await writeFile(join(root, 'api', 'index.html'), page);
  await writeFile(join(root, 'mcp'), page);
  const { port } = await start();
  const html = { Accept: 'text/html' };
  for (const path of ['/api', '/api/', '/api/index.html', '/%61pi/index.html']) {
    const res = await getResponse(port, path, { headers: html });
    assert.equal(res.status, 404, path);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.deepEqual(JSON.parse(res.bytes), { error: 'API endpoint not found' });
  }
  for (const path of ['/mcp', '/mcp/', '/mcp/missing']) {
    const res = await getResponse(port, path, { method: 'POST', headers: html });
    assert.equal(res.status, path === '/mcp' ? 501 : 404);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.deepEqual(JSON.parse(res.bytes), {
      jsonrpc: '2.0', id: null, error: {
        code: -32000, message: path === '/mcp' ? 'MCP requires a configured database' : 'MCP endpoint not found',
      },
    });
  }
  for (const path of ['/outside.txt', '/../index.html', '/%2e%2e/index.html']) {
    assert.equal((await getResponse(port, path)).status, 404, path);
  }
  assert.equal((await getResponse(port, '/apiculture', { headers: html })).bytes.toString(), page);
  assert.equal((await getResponse(port, '/mcp-reader', { headers: html })).bytes.toString(), page);
  assert.equal((await getResponse(port, '/reader/item', { method: 'POST', headers: html })).status, 404);
});

test('Rust binds to loopback by default and accepts an explicit wildcard listener', { timeout: 15_000 }, async (t) => {
  const { run, start } = await fixture(t);
  const first = await start();
  const wildcard = await start({ SNATCH_RUST_API_HOST: '0.0.0.0' });
  for (const { port } of [first, wildcard]) {
    assert.deepEqual(json(await getResponse(port, '/api/health?probe=1'), 200), { status: 'ok' });
  }
  run([], { SNATCH_RUST_API_HOST: 'invalid' }, 1);
  run([], { SNATCH_RUST_API_PORT: String(first.port) }, 1);

  for (const [{ child, closed, port }, signal] of [[first, 'SIGTERM'], [wildcard, 'SIGINT']]) {
    assert.ok(child.kill(signal));
    assert.deepEqual(await closed, [0, null]);
    await assert.rejects(getResponse(port, '/api/health'), { code: 'ECONNREFUSED' });
  }
});

test('Rust serves Reader cache, compression and range contracts', { timeout: 15_000 }, async (t) => {
  const { root, start } = await fixture(t);
  const asset = '/assets/index-B6v_U-0b.js';
  const missing = '/assets/missing-B6v_U-0b.js';
  const script = 'console.log("Snatch");\n'.repeat(100);
  await mkdir(join(root, 'assets'));
  await writeFile(join(root, asset), script);
  await writeFile(join(root, 'assets', 'plain.js'), script);
  const { port } = await start();

  const html = { Accept: 'text/html' };
  for (const path of ['/', '/index.html', '/reader/item', missing]) {
    const res = await getResponse(port, path, { headers: html });
    assert.equal(res.status, 200, path);
    assert.equal(res.headers['cache-control'], 'no-cache', path);
    assert.match(res.headers['content-type'], /^text\/html\b/);
    assert.equal(res.bytes.toString(), page, path);
  }
  const fallback = await getResponse(port, '/reader/item', { headers: { ...html, 'Accept-Encoding': 'gzip' } });
  assert.equal(fallback.status, 200);
  assert.equal(fallback.headers['cache-control'], 'no-cache');
  assert.equal(fallback.headers['content-encoding'], 'gzip');
  assert.deepEqual(fallback.headers.vary.toLowerCase().split(/,\s*/).sort(), ['accept', 'accept-encoding']);
  assert.equal(gunzipSync(fallback.bytes).toString(), page);

  const absent = await getResponse(port, missing);
  assert.equal(absent.status, 404);
  assert.equal(absent.headers['cache-control'], undefined);
  assert.match(absent.headers.vary, /\baccept\b/i);

  for (const [accepted, encoding, decode] of [
    ['gzip', 'gzip', gunzipSync],
    ['deflate', 'deflate', inflateSync],
    ['gzip;q=0', undefined, bytes => bytes],
  ]) {
    const res = await getResponse(port, asset, { headers: { 'Accept-Encoding': accepted } });
    assert.equal(res.status, 200, accepted);
    assert.equal(res.headers['cache-control'], 'public, max-age=31536000, immutable');
    assert.equal(res.headers['content-encoding'], encoding);
    assert.equal(res.headers.vary.toLowerCase(), 'accept-encoding');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(decode(res.bytes).toString(), script);
  }

  const plain = await getResponse(port, '/assets/plain.js');
  assert.equal(plain.status, 200);
  assert.equal(plain.headers['cache-control'], undefined);
  assert.equal(plain.bytes.toString(), script);
  const partial = await getResponse(port, asset, { headers: { 'Accept-Encoding': 'gzip', Range: 'bytes=0-1499' } });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers['content-encoding'], undefined);
  assert.equal(partial.headers['content-range'], 'bytes 0-1499/' + script.length);
  assert.equal(partial.headers['accept-ranges'], 'bytes');
  assert.equal(partial.bytes.toString(), script.slice(0, 1500));

  for (const [path, cache] of [['/index.html', 'no-cache'], ['/api/health', 'no-store']]) {
    const res = await getResponse(port, path, { method: 'HEAD', headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(res.status, 200, path);
    assert.equal(res.headers['cache-control'], cache, path);
    assert.equal(res.bytes.length, 0, path);
  }
});

test('Rust drains claimed articles on shutdown and leaves queued work available', { timeout: 15_000 }, async t => {
  const { storage, start, run } = await fixture(t);
  const path = join(storage, 'queue.db');
  const env = { ...writable, SNATCH_RUST_API_DATABASE_PATH: path, ALLOW_PRIVATE_FETCH: 'true',
    SNATCH_RUST_API_INGESTION_WORKER: 'true', SNATCH_INGESTION_CONCURRENCY: '2' };
  for (const name of ['SNATCH_RSS_CONCURRENCY', 'SNATCH_INGESTION_CONCURRENCY']) {
    for (const value of ['0', '17', 'invalid']) assert.ok(run([], { ...env, [name]: value }, 1).includes(name));
  }
  run(['migrate'], env, 0);
  const pending = [];
  const ready = Promise.withResolvers();
  const server = createServer((req, res) => {
    pending.push(res);
    if (pending.length === 2) ready.resolve();
  });
  t.after(() => { server.close(); server.closeAllConnections(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.function('random_uuid', () => randomUUID());
  db.exec("INSERT INTO tenants VALUES ('test')");
  for (let i = 0; i < 3; i++) {
    const id = randomUUID();
    db.prepare("INSERT INTO items (tenant_id,id,url,title) VALUES ('test',?,?, 'Article')")
      .run(id, 'http://127.0.0.1:' + server.address().port + '/' + i);
    db.prepare("INSERT INTO ingestion_jobs (tenant_id,item_id,browser_only) VALUES ('test',?,0)").run(id);
  }
  const { child, closed, port } = await start(env);
  await ready.promise;
  child.kill('SIGTERM');
  await t.waitFor(async () => {
    await assert.rejects(getResponse(port, '/health'), { code: 'ECONNREFUSED' });
  });
  for (const res of pending) res.writeHead(200, { 'content-type': 'text/html' }).end(page);
  assert.equal((await closed)[0], 0);
  assert.equal(pending.length, 2);
  assert.equal(db.prepare("SELECT count(*) AS n FROM items WHERE status = 'ready'").get().n, 2);
  assert.deepEqual(db.prepare('SELECT attempts FROM ingestion_jobs').all().map(row => row.attempts), [0]);
});

test('Rust requires explicit SQLite and worker storage configuration outside Reader', { timeout: 30_000 }, async (t) => {
  const { root, storage, run, start } = await fixture(t);
  const path = join(storage, 'test.db');
  const env = { SNATCH_RUST_API_DATABASE_PATH: path };
  const { port } = await start({ DATABASE_PATH: path, STORAGE_DIR: storage });
  assert.deepEqual(json(await getResponse(port, '/api/auth/me'), 404), { error: 'API endpoint not found' });
  run([], { ...writable, DATABASE_PATH: path }, 1);
  run([], env, 1);
  run([], { SNATCH_RUST_API_DATABASE_PATH: '' }, 1);
  assert.deepEqual(await readdir(storage), []);

  run(['migrate'], { ...writable, ...env }, 0);
  const uninitialized = join(storage, 'uninitialized.db');
  new DatabaseSync(uninitialized).close();
  run([], { SNATCH_RUST_API_DATABASE_PATH: uninitialized }, 1);

  const inside = join(root, 'inside.db');
  await copyFile(path, inside);
  run([], { SNATCH_RUST_API_DATABASE_PATH: inside }, 1);

  for (const flag of ['SNATCH_RUST_API_BOOK_CLEANUP', 'SNATCH_RUST_API_EBOOK_WORKER']) {
    const worker = { ...env, [flag]: 'true' };
    run([], { ...worker, SNATCH_RUST_API_STORAGE_DIR: storage }, 1);
    run([], { ...worker, ...writable, STORAGE_DIR: storage }, 1);
    run([], { ...worker, ...writable, SNATCH_RUST_API_STORAGE_DIR: root }, 1);
  }
  await symlink(root, join(storage, 'books'));
  run([], { ...env, ...writable, SNATCH_RUST_API_EBOOK_WORKER: 'true', SNATCH_RUST_API_STORAGE_DIR: storage }, 1);
});

test('Rust marks only unread non-archived items of the selected newsletter source as read', async t => {
  const { storage, run, start } = await fixture(t);
  const path = join(storage, 'newsletters.db');
  const env = { ...writable, SNATCH_RUST_API_DATABASE_PATH: path, AUTO_LOGIN_SINGLE_USER: 'true' };
  run(['migrate'], env, 0);
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  db.function('random_uuid', () => randomUUID());
  db.exec(
    "INSERT INTO tenants VALUES ('reader');" +
    "INSERT INTO users VALUES ('user', 'reader', 'reader@example.test', 'unused');" +
    "INSERT INTO tenant_members VALUES ('reader', 'user');" +
    "INSERT INTO single_user_admin (tenant_id, user_id) VALUES ('reader', 'user');",
  );
  const sourceId = randomUUID();
  const other = randomUUID();
  const source = db.prepare("INSERT INTO sources (tenant_id, id, kind, address, title) VALUES ('reader', ?, 'email', ?, ?)");
  source.run(sourceId, 'daily@example.test', 'Daily');
  source.run(other, 'weekly@example.test', 'Weekly');
  const item = db.prepare(
    "INSERT INTO items (tenant_id, id, kind, source_id, url, title, location, is_read) VALUES ('reader', ?, 'email', ?, '', ?, ?, ?)",
  );
  item.run(randomUUID(), sourceId, 'Inbox', 'inbox', 0);
  item.run(randomUUID(), sourceId, 'Feed', 'feed', 0);
  item.run(randomUUID(), sourceId, 'Read', 'feed', 1);
  item.run(randomUUID(), sourceId, 'Archived', 'archive', 0);
  item.run(randomUUID(), other, 'Other', 'feed', 0);

  const { port } = await start(env);
  const mark = () => getResponse(port, '/api/items/mark-all-read', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sourceId }),
  });
  assert.deepEqual(json(await mark(), 200), { updatedCount: 2 });
  const unread = db.prepare('SELECT title FROM items WHERE NOT is_read ORDER BY title').all();
  assert.deepEqual(unread.map(row => row.title), ['Archived', 'Other']);
  assert.deepEqual(json(await mark(), 200), { updatedCount: 0 });
});

test('Rust isolates Reader items across tenants and enforces session and bearer permissions', { timeout: 20_000 }, async (t) => {
  const { storage, run, start } = await fixture(t);
  const path = join(storage, 'test.db');
  const env = { SNATCH_RUST_API_DATABASE_PATH: path, SINGLE_USER_MODE: 'false', ALLOW_SIGNUP: 'false' };
  run(['migrate'], { ...env, ...writable }, 0);

  const shared = 'abcdef00-0000-4000-8000-000000000001';
  const foreign = 'abcdef00-0000-4000-8000-000000000002';
  const session = randomBytes(32).toString('base64url');
  const reader = 'snatch_' + randomBytes(32).toString('base64url');
  const writer = 'snatch_' + randomBytes(32).toString('base64url');
  const hash = value => createHash('sha256').update(value).digest('hex');
  const db = new DatabaseSync(path);
  try {
    db.function('random_uuid', () => randomUUID());
    db.exec(
      "INSERT INTO tenants VALUES ('reader'), ('other');" +
      "INSERT INTO users VALUES ('user', 'reader', 'reader@example.test', 'unused');" +
      "INSERT INTO tenant_members VALUES ('reader', 'user');",
    );
    db.prepare("INSERT INTO sessions VALUES (?, 'reader', 'user', '9999-01-01T00:00:00Z')").run(hash(session));
    const token = db.prepare('INSERT INTO personal_access_tokens (tenant_id, id, name, scope, token_hash) VALUES (?, ?, ?, ?, ?)');
    token.run('reader', 'read', 'Fixture reader', 'read_only', hash(reader));
    token.run('other', 'write', 'Fixture writer', 'read_write', hash(writer));
    const item = db.prepare("INSERT INTO items (tenant_id, id, url, title) VALUES (?, ?, 'https://example.test/item', ?)");
    item.run('reader', shared, 'Reader item');
    item.run('other', shared, 'Other item');
    item.run('other', foreign, 'Other private item');
  } finally {
    db.close();
  }

  const readOnly = await start(env);
  const { port } = await start({ ...env, ...writable });
  const member = { Cookie: ['snatch_session', session].join('=') };
  const read = { Authorization: 'Bearer ' + reader };
  const write = { Authorization: 'Bearer ' + writer };
  const article = '/api/items/' + shared;
  const otherArticle = '/api/items/' + foreign;

  for (const current of [readOnly.port, port]) {
    assert.deepEqual(json(await getResponse(current, '/api/auth/me', { headers: member }), 200), {
      user: { email: 'reader@example.test' }, allowSignup: false,
    });
    assert.deepEqual(json(await getResponse(current, '/api/auth/me', { headers: read }), 200), {
      user: null, allowSignup: false,
    });
    const list = json(await getResponse(current, '/api/items', { headers: read }), 200);
    assert.deepEqual(list.map(({ id, title }) => [id, title]), [[shared, 'Reader item']]);
    const otherList = json(await getResponse(current, '/api/items', { headers: write }), 200);
    assert.deepEqual(otherList.map(({ id }) => id).sort(), [shared, foreign]);
    assert.equal(json(await getResponse(current, article, { headers: write }), 200).title, 'Other item');
    assert.deepEqual(json(await getResponse(current, otherArticle, { headers: member }), 404), { error: 'Item not found' });
    assert.deepEqual(json(await getResponse(current, article), 401), { error: 'Authentication required' });
    const invalid = { ...member, Authorization: 'Bearer invalid' };
    assert.deepEqual(json(await getResponse(current, article, { headers: invalid }), 401), { error: 'Authentication required' });
  }

  const patch = (current, endpoint, headers) => getResponse(current, endpoint, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json', ...headers }, body: '{"isRead":true}',
  });
  assert.deepEqual(json(await patch(readOnly.port, article, write), 404), { error: 'API endpoint not found' });
  assert.deepEqual(json(await patch(port, article, {}), 401), { error: 'Authentication required' });
  assert.deepEqual(json(await patch(port, article, { ...member, ...read }), 403), { error: 'Insufficient permission' });
  assert.deepEqual(json(await patch(port, article, { ...member, 'Sec-Fetch-Site': 'cross-site' }), 403), { error: 'Cross-origin request' });
  assert.deepEqual(json(await patch(port, otherArticle, member), 404), { error: 'Item not found' });
  assert.equal(json(await getResponse(port, article, { headers: member }), 200).isRead, false);
  assert.equal(json(await getResponse(port, article, { headers: write }), 200).isRead, false);
  assert.equal(json(await getResponse(port, otherArticle, { headers: write }), 200).isRead, false);

  json(await patch(port, article, write), 200);
  assert.equal(json(await getResponse(readOnly.port, article, { headers: write }), 200).isRead, true);
  assert.equal(json(await getResponse(readOnly.port, article, { headers: member }), 200).isRead, false);
  json(await patch(port, article, member), 200);
  assert.equal(json(await getResponse(readOnly.port, article, { headers: read }), 200).isRead, true);
});
