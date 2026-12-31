import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test, { type TestContext } from 'node:test';
import { gunzipSync, inflateSync } from 'node:zlib';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { createApp } from '../src/app.js';
import { createSession, createToken, revokeSession, revokeToken, seedAdmin, signup, type AuthConfig } from '../src/auth.js';
import { Database, migrate } from '../src/db.js';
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

function startRust(t: TestContext, root: string, port = 0, env: Record<string, string> = {}, cwd?: string) {
  assert.ok(rustBinary);
  const child = spawn(rustBinary, [], {
    env: { SNATCH_WEB_ROOT: root, SNATCH_RUST_API_PORT: String(port), ...env },
    cwd,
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

async function startRustListener(t: TestContext, root: string, env?: Record<string, string>) {
  const { child, closed } = startRust(t, root, 0, env);
  const output = createInterface({ input: child.stdout });
  const [line] = await Promise.race([
    once(output, 'line'),
    closed.then(([code, signal]) => { throw new Error('Rust API exited before startup: ' + (code ?? signal)); }),
  ]);
  const port = Number(String(line).match(/http:\/\/127\.0\.0\.1:(\d+)$/)?.[1]);
  assert.ok(port > 0);
  return { child, closed, port };
}

async function startNodeListener(t: TestContext, root: string, db: Database, config: AuthConfig) {
  const app = createHttpApp(createApp(db, config), root);
  const node = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
  t.after(() => new Promise<void>((resolve, reject) => node.close(error => error ? reject(error) : resolve())));
  await once(node, 'listening');
  const address = node.address();
  assert.ok(address && typeof address === 'object');
  return address.port;
}

test('Rust and Node agree on health and Reader HTTP behavior', { skip: !rustBinary, timeout: 10_000 }, async (t) => {
  const root = await readerRoot(t);
  const db = new Database(':memory:');
  t.after(() => db.end());
  const nodePort = await startNodeListener(t, root, db, { singleUser: false, allowSignup: false, autoLogin: false });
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
      getResponse(rust.port, path, options), getResponse(nodePort, path, options),
    ]);
    assert.deepEqual(select(actual), select(expected), JSON.stringify([path, options]));
    assert.equal(actual.headers.get('x-content-type-options'), 'nosniff');
  }
});

test('Rust and Node agree on identity from the same SQLite file', { skip: !rustBinary, timeout: 15_000 }, async (t) => {
  const root = await readerRoot(t);
  const data = await mkdtemp(join(tmpdir(), 'snatch-http-db-'));
  const path = join(data, 'test.db');
  const db = new Database(path);
  t.after(async () => {
    await db.end();
    await rm(data, { recursive: true, force: true });
  });
  await migrate(db);
  const mode = (singleUser: boolean, autoLogin: boolean, allowSignup = true) => ({ singleUser, autoLogin, allowSignup });

  async function compare(config: AuthConfig) {
    const rust = await startRustListener(t, root, {
      SNATCH_RUST_API_DATABASE_PATH: path,
      SINGLE_USER_MODE: String(config.singleUser),
      AUTO_LOGIN_SINGLE_USER: String(config.autoLogin),
      ALLOW_SIGNUP: String(config.allowSignup),
    });
    const node = await startNodeListener(t, root, db, config);
    return async (name: string, email: string | null, options?: RequestOptions) => {
      const endpoint = '/api/auth/me?probe=1';
      const responses = await Promise.all([getResponse(rust.port, endpoint, options), getResponse(node, endpoint, options)]);
      for (const [index, response] of responses.entries()) {
        const label = (index ? 'Node: ' : 'Rust: ') + name;
        assert.equal(response.status, 200, label);
        assert.match(response.headers.get('content-type') ?? '', /^application\/json/i, label);
        assert.equal(response.headers.get('cache-control'), 'no-store', label);
        assert.equal(response.headers.has('set-cookie'), false, label);
        if (options?.method === 'HEAD') assert.equal(response.body, '', label);
        else assert.deepEqual(JSON.parse(response.body), {
          user: email ? { email } : null,
          allowSignup: !config.singleUser && config.allowSignup,
        }, label);
      }
    };
  }

  const adminEmail = 'admin@example.test';
  const multi = await compare(mode(false, true));
  const single = await compare(mode(true, false));
  const auto = await compare(mode(true, true));
  await auto('no seeded admin', null);
  await seedAdmin(db, { email: adminEmail, password: 'synthetic test password' });
  const { rows: [admin] } = await db.query<{ tenantId: string; userId: string; email: string }>(
    'SELECT m.tenant_id AS tenantId, m.user_id AS userId, u.email FROM single_user_admin m JOIN users u ON u.id = m.user_id',
  );
  assert.ok(admin);
  const reader = await signup(db, { email: 'reader@example.test', password: 'synthetic test password' });
  assert.ok(reader);
  const readerCookie = await createSession(db, reader);
  const adminCookie = await createSession(db, admin);
  const active = { headers: { Cookie: 'snatch_session=' + readerCookie } };
  const administrator = { headers: { Cookie: 'snatch_session=' + adminCookie } };
  const read = await createToken(db, reader.tenantId, 'reader', 'read_only');
  const write = await createToken(db, admin.tenantId, 'admin', 'read_write');
  const withAuthorization = (value: string) => ({ headers: { ...active.headers, Authorization: value } });

  await multi('anonymous, including disabled multi-tenant auto-login', null);
  await (await compare(mode(false, false, false)))('signup disabled', null);
  await multi('Node reader session', reader.email, active);
  await multi('Node admin session', admin.email, administrator);
  await multi('HEAD', reader.email, { ...active, method: 'HEAD' });
  await multi('quoted and percent-encoded cookie', reader.email, {
    headers: { Cookie: 'other=1; snatch_session="%' + readerCookie.charCodeAt(0).toString(16) + readerCookie.slice(1) + '"' },
  });
  await multi('malformed cookie', null, { headers: { Cookie: 'snatch_session=%FF' } });
  await multi('invalid Authorization blocks session', null, withAuthorization('Basic invalid'));
  await multi('read-only bearer is not a member', null, withAuthorization('bEaReR ' + read.token));
  await multi('read-write bearer is not a member', null, withAuthorization('Bearer ' + write.token));
  await single('anonymous', null);
  await single('rejects another tenant session', null, active);
  await single('admin session', admin.email, administrator);
  await auto('automatic admin', admin.email);
  await auto('another tenant session cannot impersonate admin', admin.email, active);
  await auto('invalid Authorization blocks fallback', null, withAuthorization(''));
  await auto('another tenant bearer cannot use auto-login', null, withAuthorization('Bearer ' + read.token));
  await auto('admin bearer cannot use auto-login', null, withAuthorization('Bearer ' + write.token));

  await db.query('UPDATE sessions SET expires_at = $1 WHERE tenant_id = $2', [new Date(0), reader.tenantId]);
  await multi('expired session', null, active);
  await auto('expired session uses automatic admin', admin.email, active);
  await revokeSession(db, adminCookie);
  await single('revoked session', null, administrator);
  await revokeToken(db, admin.tenantId, write.id);
  await auto('revoked bearer cannot use auto-login', null, withAuthorization('Bearer ' + write.token));
});

test('Rust requires an explicit existing development SQLite file', { skip: !rustBinary, timeout: 10_000 }, async (t) => {
  const root = await readerRoot(t);
  const data = await mkdtemp(join(tmpdir(), 'snatch-http-invalid-db-'));
  t.after(() => rm(data, { recursive: true, force: true }));
  const path = join(data, 'test.db');
  const staticOnly = await startRustListener(t, root, { DATABASE_PATH: path, STORAGE_DIR: data });
  const response = await getResponse(staticOnly.port, '/api/auth/me');
  assert.equal(response.status, 404);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await readdir(data), []);
  const rejectStartup = async (databasePath: string) => {
    const { closed } = startRust(t, root, 0, { SNATCH_RUST_API_DATABASE_PATH: databasePath }, data);
    const [code, signal] = await closed;
    assert.equal(signal, null);
    assert.ok(typeof code === 'number' && code !== 0);
  };
  await rejectStartup(path);
  await rejectStartup('');
  assert.deepEqual(await readdir(data), []);

  const uninitialized = new Database(path);
  await uninitialized.end();
  await rejectStartup(path);
  const insideReaderPath = join(root, 'test.db');
  const insideReader = new Database(insideReaderPath);
  try {
    await migrate(insideReader);
  } finally {
    await insideReader.end();
  }
  await rejectStartup(insideReaderPath);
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
