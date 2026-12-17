import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import { epub, pdf } from './book-fixtures.mjs';

const baseItem = { url: '', location: 'inbox', isRead: false, tags: [], progress: 0, status: 'ready', html: '', markdown: '' };
const paper = { ...baseItem, id: 'pdf', kind: 'pdf', title: 'PDF Test Book', sourceId: null };
const novel = { ...baseItem, id: 'epub', kind: 'epub', title: 'EPUB Test Book', sourceId: null };
const newsletter = { ...baseItem, id: 'email', kind: 'email', title: 'Newsletter example', sourceId: 'email', location: 'feed', html: '<table><tbody><tr><td>Newsletter layout</td></tr></tbody></table><img src="https://example.invalid/newsletter.png"><a href="https://example.invalid/confirm">Confirm subscription</a>' };

async function fixture(t, viewport) {
  const server = await createServer({ server: { host: '127.0.0.1', port: 0, proxy: {} } });
  await server.listen();
  t.after(() => server.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport });
  const base = server.resolvedUrls.local[0];
  const items = [paper, novel, newsletter];
  const progress = new Map();
  const sources = [{ id: 'email', kind: 'email', address: 'reader@example.invalid', title: 'Newsletter source', autoInbox: false }];
  let alias = 'reader@example.invalid';
  let upload;
  let imported;
  let opml;
  const requests = [];
  page.on('request', (request) => requests.push(request.url()));
  await page.route('https://example.invalid/**', (route) => route.fulfill({ status: 204 }));
  await page.route('**/api/**', (route) => {
    const req = route.request();
    const { pathname: path, searchParams: query } = new URL(req.url());
    const json = (value) => route.fulfill({ json: value });
    if (path === '/api/auth/me') return json({ user: { email: 'reader@example.invalid' } });
    if (path === '/api/tags') return json([]);
    if (path === '/api/items') return json(items.filter((item) => (!query.has('location') || item.location === query.get('location')) && (!query.has('sourceId') || item.sourceId === query.get('sourceId'))));
    if (path.startsWith('/api/items/')) return json(items.find((item) => item.id === path.split('/').at(-1)));
    if (path === '/api/feeds' && req.method() === 'GET') return json(sources);
    if (path === '/api/feeds' && req.method() === 'POST') {
      const { url, title } = req.postDataJSON();
      const source = { id: 'rss', kind: 'rss', address: url, title, autoInbox: false };
      sources.push(source);
      return json(source);
    }
    if (path === '/api/feeds/opml' && req.method() === 'POST') {
      opml = req.postData();
      return json({ imported: 1 });
    }
    if (path === '/api/feeds/opml') return route.fulfill({ body: '<opml version="2.0"/>', headers: { 'content-type': 'application/xml', 'content-disposition': 'attachment; filename="snatch.opml"' } });
    if (path === '/api/feeds/rss' && req.method() === 'PATCH') {
      Object.assign(sources.find((s) => s.id === 'rss'), req.postDataJSON());
      return json(sources.find((s) => s.id === 'rss'));
    }
    if (path === '/api/feeds/rss' && req.method() === 'DELETE') {
      sources.splice(sources.findIndex((s) => s.id === 'rss'), 1);
      return route.fulfill({ status: 204 });
    }
    if (path === '/api/email/alias') return json({ address: alias });
    if (path === '/api/email/alias/regenerate') { alias = 'updated@example.invalid'; return json({ address: alias }); }
    if (path === '/api/books/upload') { upload = req; return json({ id: 'pdf' }); }
    if (path === '/api/books/import') { imported = req.postDataJSON(); return json({ id: 'epub' }); }
    const [, , , id, action] = path.split('/');
    const item = items.find((entry) => entry.id === id);
    if (action === 'file') return route.fulfill({ body: id === 'pdf' ? pdf() : epub() });
    if (action === 'progress') { progress.set(id, req.postDataJSON()); return json(progress.get(id)); }
    if (item) return json({ ...item, author: 'Test Author', filename: 'book.' + item.kind, hasCover: false, ...progress.get(id) });
    return route.fulfill({ status: 404 });
  });
  await page.goto(base);
  return { page, items, sources, progress, requests, upload: () => upload, imported: () => imported, opml: () => opml };
}

test('PDF upload, page resume and EPUB import, rendering and in-paragraph resume', async (t) => {
  const { page, progress, requests, upload, imported } = await fixture(t);
  await page.getByRole('complementary').getByRole('button', { name: 'Add a book' }).click();
  await page.locator('input[type=file]').setInputFiles({ name: 'My book.pdf', mimeType: 'application/pdf', buffer: pdf() });
  await page.getByRole('button', { name: 'Upload book' }).click();
  await page.locator('canvas[aria-label="PDF page 1"]:visible').waitFor();
  assert.equal(upload().headers()['x-filename'], 'My%20book.pdf');
  assert.deepEqual(upload().postDataBuffer(), pdf());
  await page.getByRole('button', { name: 'Next page' }).click();
  await page.waitForResponse((response) => response.url().endsWith('/pdf/progress'));
  assert.deepEqual(progress.get('pdf'), { page: 2 });
  await page.reload();
  await page.getByRole('button', { name: /PDF Test Book/ }).click();
  await page.locator('canvas[aria-label="PDF page 2"]:visible').waitFor();

  await page.getByRole('complementary').getByRole('button', { name: 'Add a book' }).click();
  await page.getByRole('textbox', { name: 'Or import by URL' }).fill('https://example.invalid/book.epub');
  await page.getByRole('button', { name: 'Import book' }).click();
  const chapter = page.frameLocator('iframe[title="EPUB chapter"]');
  await chapter.getByText('External reference').waitFor();
  assert.deepEqual(imported(), { url: 'https://example.invalid/book.epub' });
  assert.equal(await chapter.getByText('External reference').getAttribute('href'), null);
  assert.equal(await chapter.getByAltText('Remote image').count(), 0);
  await chapter.getByAltText('Cover artwork').waitFor();
  assert.equal(await chapter.getByAltText('Cover artwork').evaluate((image) => image.naturalWidth), 1);
  assert.equal(await page.title(), 'Snatch');
  assert.ok(!requests.some((url) => url.includes('/unexpected-')));
  const saved = page.waitForResponse((response) => response.url().endsWith('/epub/progress'));
  await chapter.locator('body').evaluate((body) => body.ownerDocument.defaultView.scrollTo(0, 1820));
  await saved;
  assert.match(progress.get('epub').cfi, /!.*:[1-9][0-9]+\)$/);
  await page.reload();
  await page.getByRole('button', { name: /EPUB Test Book/ }).click();
  await chapter.getByText('External reference').waitFor({ state: 'attached' });
  const frame = page.frames().find((frame) => frame.url() === 'about:srcdoc');
  await frame.waitForFunction(() => Math.abs(scrollY - 1820) < 40);
});

test('desktop source settings, OPML, alias rotation, incoming items and newsletter layout', async (t) => {
  const { page, sources, items, opml } = await fixture(t);
  await page.getByRole('button', { name: 'Manage sources' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('RSS address').fill('https://example.invalid/feed.xml');
  await dialog.getByLabel('Title (optional)').fill('RSS example');
  await dialog.getByRole('button', { name: 'Subscribe' }).click();
  let feed = dialog.locator('form.source-settings').filter({ hasText: 'https://example.invalid/feed.xml' });
  await feed.getByLabel('Send new items to Inbox').check();
  await feed.getByLabel('Source title').fill('Renamed feed');
  await feed.getByRole('button', { name: 'Save settings' }).click();
  await dialog.getByRole('button', { name: 'Regenerate address' }).click();
  await dialog.getByRole('button', { name: 'Regenerate', exact: true }).click();
  await dialog.locator('input[value="updated@example.invalid"]').waitFor();
  assert.deepEqual(sources[1], { id: 'rss', kind: 'rss', address: 'https://example.invalid/feed.xml', title: 'Renamed feed', autoInbox: true });
  const file = '<opml version="2.0"><body/></opml>';
  const importing = page.waitForResponse((response) => response.url().endsWith('/feeds/opml') && response.request().method() === 'POST');
  await dialog.locator('input[type=file]').setInputFiles({ name: 'feeds.opml', mimeType: 'text/xml', buffer: Buffer.from(file) });
  await importing;
  assert.equal(opml(), file);
  const download = page.waitForEvent('download');
  await dialog.getByRole('link', { name: 'Export OPML' }).click();
  assert.match((await download).suggestedFilename(), /[.]opml$/);
  await dialog.getByRole('button', { name: 'Close dialog' }).click();
  await page.getByRole('button', { name: 'Newsletter source' }).click();
  await page.getByRole('button', { name: /Newsletter example/ }).click();
  assert.equal(await page.getByText('Newsletter layout').locator('xpath=ancestor::table').evaluate((table) => getComputedStyle(table).display), 'table');
  assert.equal(await page.locator('.newsletter img').getAttribute('referrerpolicy'), 'no-referrer');
  assert.equal(await page.getByRole('link', { name: 'Confirm subscription' }).getAttribute('href'), 'https://example.invalid/confirm');
  items.push({ ...newsletter, id: 'later-news', title: 'New ready item' });
  await page.getByRole('button', { name: /New ready item/ }).waitFor({ timeout: 8000 });
  await page.getByRole('button', { name: 'Manage sources' }).click();
  feed = dialog.locator('form.source-settings').filter({ hasText: 'https://example.invalid/feed.xml' });
  await feed.getByRole('button', { name: 'Unsubscribe' }).click();
  await dialog.getByRole('button', { name: 'Confirm unsubscribe' }).click();
  await feed.waitFor({ state: 'detached' });
});

test('mobile navigation opens a specific source and the reader', async (t) => {
  const { page } = await fixture(t, { width: 390, height: 844 });
  await page.getByRole('button', { name: 'Open navigation' }).click();
  await page.getByRole('button', { name: 'Newsletter source' }).click();
  await page.getByRole('button', { name: /Newsletter example/ }).click();
  await page.getByRole('heading', { name: 'Newsletter example' }).waitFor();
  await page.getByRole('button', { name: 'Back to list' }).click();
  await page.getByRole('heading', { name: 'Newsletter source' }).waitFor();
});
