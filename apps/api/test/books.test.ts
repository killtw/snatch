import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ReadableStream } from 'node:stream/web';
import { test } from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';
import pg from 'pg';
import { createApp } from '../src/app.js';
import { createToken } from '../src/auth.js';
import { extractOne } from '../src/books.js';
import { migrate } from '../src/db.js';

const cover = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aCpoAAAAASUVORK5CYII=', 'base64');
const zipFiles = new Map<string, string | Buffer>([
  ['mimetype', 'application/epub+zip'],
  ['META-INF/container.xml', '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles>' +
    '<rootfile full-path="content/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'],
  ['content/book.opf', '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">' +
    '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">' +
    '<dc:identifier id="id">urn:uuid:7636c10c-04bb-4f68-a64c-8df35657ca37</dc:identifier>' +
    '<dc:title>\u958b\u653e\u96fb\u5b50\u66f8</dc:title><dc:creator>\u767d\u5c71</dc:creator><dc:language>zh-Hant</dc:language>' +
    '<meta property="dcterms:modified">2020-01-01T00:00:00Z</meta></metadata><manifest>' +
    '<item id="cover" href="../cover.png" media-type="image/png" properties="cover-image"/>' +
    '<item id="c1" href="chapter%20one.xhtml" media-type="application/xhtml+xml" properties="nav"/>' +
    '</manifest><spine><itemref idref="c1"/></spine></package>'],
  ['content/chapter one.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">' +
    '<head><title>Chapter 1</title></head><body><nav epub:type="toc"><ol><li>' +
    '<a href="#chapter">First chapter</a></li></ol></nav><p id="chapter">\u53f0\u7063\u6d77\u5cb8<span>\u5c0e\u89bd</span></p>' +
    '<script>invisibleMarker</script></body></html>'],
  ['cover.png', cover],
]);

function epub(files = zipFiles) {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, value] of files) {
    const filename = Buffer.from(name);
    const content = Buffer.from(value);
    const method = name === 'mimetype' ? 0 : 8;
    const data = method === 0 ? content : deflateRawSync(content);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x800, 6);
    header.writeUInt16LE(method, 8);
    header.writeUInt32LE(crc32(content), 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(content.length, 22);
    header.writeUInt16LE(filename.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    entry.writeUInt16LE(20, 4);
    header.copy(entry, 6, 4);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, filename);
    local.push(header, filename, data);
    offset += header.length + filename.length + data.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.size, 8);
  end.writeUInt16LE(files.size, 10);
  end.writeUInt32LE(central.reduce((sum, object) => sum + object.length, 0), 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

function pdf() {
  // Explicit ToUnicode mapping makes the PDF fixture independent of its host's fonts.
  const unicode = '/CIDInit /ProcSet findresource begin 12 dict begin begincmap ' +
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def ' +
    '/CMapName /Adobe-Identity-UCS def /CMapType 2 def 1 begincodespacerange <00> <FF> endcodespacerange ' +
    '4 beginbfchar <41> <95B1> <42> <8B80> <43> <5668> <44> <6E2C> endbfchar ' +
    'endcmap CMapName currentdict /CMap defineresource pop end end';
  const stream = (body: string) => '<< /Length ' + body.length + ' >>\nstream\n' + body + '\nendstream';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 7 0 R >>',
    stream('BT /F1 18 Tf 15 160 Td (ABCD) Tj ET'),
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>',
    stream(unicode),
    '<< /Title (PDF Test Book) /Author (Test Author) >>',
  ];
  let document = '%PDF-1.4\n';
  const offsets = objects.map((object, index) => {
    const offset = document.length;
    document += (index + 1) + ' 0 obj\n' + object + '\nendobj\n';
    return offset.toString().padStart(10, '0') + ' 00000 n \n';
  });
  const xref = document.length;
  document += 'xref\n0 9\n0000000000 65535 f \n' + offsets.join('') +
    'trailer\n<< /Size 9 /Root 1 0 R /Info 8 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  return Buffer.from(document);
}

const connectionString = process.env.TEST_DATABASE_URL;

test('Ebook upload, index, import, download and progress with PostgreSQL', {
  timeout: 25_000, skip: connectionString ? false : 'set TEST_DATABASE_URL to a dedicated PostgreSQL database',
}, async (t) => {
  const schema = 'snatch_ebooks_' + randomUUID().replaceAll('-', '');
  const pgTimeouts = { connectionTimeoutMillis: 5_000, statement_timeout: 5_000 };
  const control = new pg.Pool({ connectionString, ...pgTimeouts });
  const db = new pg.Pool({ connectionString, ...pgTimeouts, options: '-c search_path=' + schema + ',public' });
  t.after(async () => {
    await db.end();
    try {
      await control.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally {
      await control.end();
    }
  });
  await control.query('CREATE SCHEMA ' + schema);
  await migrate(db);
  const storage = await mkdtemp(join(tmpdir(), 'snatch-ebooks-'));
  t.after(() => rm(storage, { recursive: true, force: true }));
  const config = { STORAGE_DIR: storage, MAX_UPLOAD_MB: '2', ALLOW_PRIVATE_FETCH: 'false' };
  for (const key of Object.keys(config) as Array<keyof typeof config>) {
    const previous = process.env[key];
    process.env[key] = config[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const app = createApp(db, { singleUser: false, autoLogin: false, allowSignup: false });
  const tenantId = randomUUID();
  const otherTenant = randomUUID();
  await db.query('INSERT INTO tenants (tenant_id) VALUES ($1), ($2)', [tenantId, otherTenant]);
  const { token } = await createToken(db, tenantId, 'test-writer', 'read_write');
  const { token: other } = await createToken(db, otherTenant, 'test-other', 'read_write');
  const { token: reader } = await createToken(db, tenantId, 'test-reader', 'read_only');

  function upload(body: Buffer | ReadableStream<Uint8Array>, file: string, actor = token, length?: number) {
    return app.request('/api/books/upload', {
      method: 'POST', duplex: 'half', body, headers: {
        Authorization: 'Bearer ' + actor, 'X-Filename': encodeURIComponent(file), 'Content-Type': 'application/octet-stream',
        ...(length === undefined ? {} : { 'Content-Length': String(length) }),
      },
    } as RequestInit);
  }
  function request(path: string, actor = token, payload?: object, method = payload ? 'PATCH' : 'GET') {
    return app.request('/api' + path, {
      method, headers: { Authorization: 'Bearer ' + actor, 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    });
  }
  async function json(response: Response | Promise<Response>, code = 200) {
    const res = await response;
    assert.equal(res.status, code, await res.clone().text());
    return res.json();
  }
  async function search(q: string, actor = token) {
    const items = await json(request('/items?q=' + encodeURIComponent(q), actor)) as Array<{ id: string; location: string }>;
    return items.map(({ id, location }) => ({ id, location }));
  }

  await t.test('validates formats and streamed size independently of client headers', async () => {
    assert.equal((await app.request('/api/books/upload', { method: 'POST', body: 'ebook' })).status, 401);
    assert.equal((await upload(pdf(), 'a.pdf', reader)).status, 403);
    assert.equal((await upload(Buffer.from('<html>fake book</html>'), 'fake.pdf')).status, 415);
    assert.equal((await upload(Buffer.from('%PDF-1.4\nnot a document'), 'fake.pdf')).status, 415);
    assert.equal((await upload(epub(new Map([['mimetype', 'application/epub+zip']])), 'fake.epub')).status, 415);
    const largeResource = epub(new Map([...zipFiles, ['extra.txt', Buffer.alloc(33 * 1024 * 1024)]]));
    assert.ok(largeResource.length < 2 * 1024 * 1024);
    assert.equal((await upload(largeResource, 'too-large.epub')).status, 415);
    assert.equal((await upload(Buffer.from('ebook'), 'book.epub', token, 2 * 1024 * 1024 + 1)).status, 413);
    const stream = new ReadableStream<Uint8Array>({ start(controller) {
      for (let i = 0; i < 3; i++) controller.enqueue(new Uint8Array(1024 * 1024));
      controller.close();
    } });
    assert.equal((await upload(stream, 'book.epub', token, 1)).status, 413);
    assert.deepEqual(await json(request('/items')), []);
    assert.deepEqual(await readdir(storage), []);
  });

  await t.test('PDF and EPUB keep originals, persist type-specific progress and index CJK from the body', async () => {
    const originalPdf = pdf();
    const originalEpub = epub(new Map([...zipFiles, ['padding', randomBytes(1_300_000)]]));
    assert.ok(originalEpub.length > 1_250_000);
    const pdfId = (await json(upload(originalPdf, '../\u95b1\u8b80.PDF'), 201) as { id: string }).id;
    const epubId = (await json(upload(originalEpub, '\u96fb\u5b50\u66f8.epub'), 201) as { id: string }).id;
    const pdfPath = '/books/' + pdfId;
    const epubPath = '/books/' + epubId;
    const cfi = 'epubcfi(/6/2!/4/2/2:0)';
    assert.deepEqual(await search('\u95b1\u8b80\u5668'), []);
    assert.equal((await request(pdfPath + '/progress', token, { page: 3 })).status, 400);
    assert.equal((await request(pdfPath + '/progress', token, { cfi })).status, 400);
    assert.equal((await request(epubPath + '/progress', token, { page: 1 })).status, 400);
    assert.equal((await request(epubPath + '/progress', reader, { cfi })).status, 403);
    assert.equal((await request(epubPath + '/progress', other, { cfi })).status, 404);
    assert.equal((await request(epubPath + '/cover')).status, 404);
    assert.deepEqual(await json(request(pdfPath + '/progress', token, { page: 2 })), { page: 2, cfi: null });
    assert.deepEqual(await json(request(epubPath + '/progress', token, { cfi })), { page: null, cfi });
    assert.deepEqual(await Promise.all([extractOne(db), extractOne(db)]), [true, true]);
    assert.equal(await extractOne(db), false);
    assert.deepEqual(await json(request(pdfPath)), {
      id: pdfId, kind: 'pdf', title: 'PDF Test Book', filename: '\u95b1\u8b80.PDF', author: 'Test Author',
      page: 2, pageCount: 2, cfi: null, hasCover: true,
    });
    assert.deepEqual(await json(request(epubPath, reader)), {
      id: epubId, kind: 'epub', title: '\u958b\u653e\u96fb\u5b50\u66f8', filename: '\u96fb\u5b50\u66f8.epub', author: '\u767d\u5c71',
      page: null, pageCount: null, cfi, hasCover: true,
    });
    for (const [path, original, type, name] of [
      [pdfPath, originalPdf, 'application/pdf', '\u95b1\u8b80.PDF'],
      [epubPath, originalEpub, 'application/epub+zip', '\u96fb\u5b50\u66f8.epub'],
    ] as const) {
      const file = await request(path + '/file', reader);
      assert.equal(file.status, 200);
      assert.equal(file.headers.get('Content-Type'), type);
      assert.equal(file.headers.get('X-Content-Type-Options'), 'nosniff');
      assert.ok(file.headers.get('Content-Disposition')?.endsWith("filename*=UTF-8''" + encodeURIComponent(name)));
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), original);
      const head = await request(path + '/file', reader, undefined, 'HEAD');
      assert.equal(head.status, 200);
      assert.equal(head.headers.get('Content-Length'), String(original.length));
      assert.equal(await head.text(), '');
      const thumbnail = await request(path + '/cover');
      assert.equal(thumbnail.status, 200);
      assert.equal(thumbnail.headers.get('Content-Type'), 'image/png');
      const png = Buffer.from(await thumbnail.arrayBuffer());
      assert.equal(png.toString('ascii', 1, 4), 'PNG');
      if (path === epubPath) assert.deepEqual(png, cover);
      for (const suffix of ['', '/file', '/cover']) assert.equal((await request(path + suffix, other)).status, 404);
    }
    assert.deepEqual(await search('\u95b1'), [{ id: pdfId, location: 'inbox' }]);
    assert.deepEqual(await search('\u95b1\u8b80\u5668'), [{ id: pdfId, location: 'inbox' }]);
    assert.deepEqual(await search('\u6d77\u5cb8\u5c0e\u89bd'), [{ id: epubId, location: 'inbox' }]);
    assert.deepEqual(await search('invisibleMarker'), []);
    assert.deepEqual(await search('\u6d77\u5cb8\u5c0e\u89bd', other), []);
  });

  await t.test('URL import uses the guarded transport and stores the fetched original', async (subtest) => {
    const original = epub();
    const server = createServer((req, res) => {
      if (req.url === '/book') res.writeHead(302, { Location: '/from-url.epub' }).end();
      else res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(original);
    });
    server.listen(0, '127.0.0.1');
    subtest.after(() => new Promise<void>((done, fail) => {
      server.close((error) => error ? fail(error) : done());
      server.closeAllConnections();
    }));
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const origin = 'http://127.0.0.1:' + address.port;
    const importBook = () => request('/books/import', token, { url: origin + '/book' }, 'POST');
    assert.equal((await importBook()).status, 422);
    process.env.ALLOW_PRIVATE_FETCH = 'true';
    const { id } = await json(importBook(), 201) as { id: string };
    const file = await request('/books/' + id + '/file');
    assert.equal(file.status, 200);
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), original);
    assert.equal((await json(request('/items/' + id)) as { url: string }).url, origin + '/from-url.epub');
  });
});
