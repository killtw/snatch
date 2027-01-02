import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';
import { epub, pdf } from './book-fixtures.mjs';

const baseItem = { url: '', location: 'inbox', isRead: false, tags: [], progress: 0, status: 'ready', html: '', markdown: '' };
const paper = { ...baseItem, id: 'pdf', kind: 'pdf', title: 'PDF Test Book', author: 'Test Author', sourceId: null };
const novel = { ...baseItem, id: 'epub', kind: 'epub', title: 'EPUB Test Book', author: 'Test Author', sourceId: null };
const newsletter = { ...baseItem, id: 'email', kind: 'email', title: 'Newsletter example', sourceId: 'email', location: 'feed', html: '<table><tbody><tr><td>Newsletter layout</td></tr></tbody></table><img src="https://example.invalid/newsletter.png"><a href="https://example.invalid/confirm">Confirm subscription</a>' };
const rssArticle = { ...baseItem, id: 'rss-article', kind: 'rss', title: 'RSS article', sourceId: 'rss', location: 'feed' };
const rssSource = { id: 'rss', kind: 'rss', address: 'https://example.invalid/feed.xml', title: 'RSS source', autoInbox: false, fetchFullContent: false };

async function fixture(t, viewport, { extraItems = [], extraSources = [], beforeMarkAll, beforeSourceWrite, ai = false } = {}) {
  const server = await createServer({
    configFile: false, envDir: false, cacheDir: 'node_modules/.vite-phase-two',
    optimizeDeps: { include: ['pdfjs-dist', 'foliate-js/epubcfi.js', 'foliate-js/epub.js', 'foliate-js/vendor/zip.js'] },
    server: { host: '127.0.0.1', port: 0 },
  });
  await server.listen();
  t.after(() => server.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport });
  const base = server.resolvedUrls.local[0];
  const items = [paper, novel, newsletter, ...extraItems].map((item) => ({ ...item }));
  const progress = new Map();
  const sources = [{ id: 'email', kind: 'email', address: 'letters@example.invalid', title: 'Newsletter source', autoInbox: false }, ...extraSources].map((entry) => ({ ...entry }));
  let alias = 'reader@example.invalid';
  let upload;
  let imported;
  let opml;
  const requests = [];
  const fonts = [];
  const patches = [];
  const markAll = [];
  const listQueries = [];
  const sourceWrites = [];
  page.on('request', (request) => {
    requests.push(request.url());
    if (request.resourceType() === 'font') fonts.push(request.url());
  });
  await page.route('https://example.invalid/**', (route) => route.fulfill({ status: 204 }));
  await page.route('**/api/**', async (route) => {
    const req = route.request();
    const { pathname: path, searchParams: query } = new URL(req.url());
    const json = (value) => route.fulfill({ json: value });
    if (path === '/api/ai/config') return json(ai ? { baseUrl: 'http://localhost:11434/v1', chatModel: 'local', keyConfigured: false } : {});
    if (path === '/api/auth/me') return json({ user: { email: 'reader@example.invalid' } });
    if (path === '/api/tags') return json([]);
    if (path === '/api/items') {
      listQueries.push(query);
      const location = query.get('location');
      const q = query.get('q')?.toLowerCase();
      const entries = items.filter((item) => (!location || (location === 'inbox'
        ? ['inbox', 'feed'].includes(item.location) && !item.isRead : location === item.location)) &&
        (!query.has('sourceId') || item.sourceId === query.get('sourceId') && item.location !== 'archive') &&
        (!q || [item.title, item.url, item.author].some((field) => field?.toLowerCase().includes(q))));
      if (query.get('sort') === 'title') entries.sort((a, b) => a.title.localeCompare(b.title));
      else if (query.get('sort') !== 'oldest') entries.reverse();
      const offset = Number(query.get('offset'));
      return json(entries.slice(offset, offset + Number(query.get('limit') ?? 100)));
    }
    if (path === '/api/items/mark-all-read' && req.method() === 'POST') {
      const scope = req.postDataJSON();
      markAll.push(scope);
      return Promise.resolve(beforeMarkAll?.()).then(() => {
        const unread = items.filter((item) => !item.isRead && (scope.sourceId
          ? item.sourceId === scope.sourceId && item.location !== 'archive' : item.location === scope.location));
        for (const item of unread) item.isRead = true;
        return json({ updatedCount: unread.length });
      });
    }
    if (path.startsWith('/api/items/')) {
      const item = items.find((item) => item.id === path.split('/').at(-1));
      if (req.method() === 'PATCH') {
        const patch = req.postDataJSON();
        patches.push({ id: item.id, ...patch });
        Object.assign(item, patch);
        if (query.get('fields') === 'summary') return json({ ...item, html: undefined, markdown: undefined });
      }
      return json(item);
    }
    if (path === '/api/feeds' && req.method() === 'GET') return json(sources);
    if (path === '/api/feeds' && req.method() === 'POST') {
      const body = req.postDataJSON();
      const change = { path, method: req.method(), body };
      sourceWrites.push(change);
      const error = await beforeSourceWrite?.(change);
      if (error) return route.fulfill({ status: 422, json: { error } });
      const source = { ...rssSource, id: 'new-rss', address: new URL('/feed.xml', body.url).href, title: 'Discovered RSS' };
      sources.push(source);
      return json(source);
    }
    if (path === '/api/feeds/opml' && req.method() === 'POST') {
      opml = req.postData();
      sources.push({ ...rssSource, id: 'opml-rss', title: 'Imported RSS', address: 'https://opml.example.invalid/feed.xml' });
      return json({ imported: 1 });
    }
    if (path === '/api/feeds/opml') return route.fulfill({ body: '<opml version="2.0"/>', headers: { 'content-type': 'application/xml', 'content-disposition': 'attachment; filename="snatch.opml"' } });
    if (path.startsWith('/api/feeds/')) {
      const body = req.method() === 'PATCH' ? req.postDataJSON() : null;
      const change = { path, method: req.method(), body };
      sourceWrites.push(change);
      const error = await beforeSourceWrite?.(change);
      if (error) return route.fulfill({ status: 500, json: { error } });
      const index = sources.findIndex((entry) => entry.id === path.split('/').at(-1));
      if (index < 0) return route.fulfill({ status: 404, json: { error: 'Unknown source' } });
      if (req.method() === 'PATCH') return json(Object.assign(sources[index], body));
      if (req.method() === 'DELETE') {
        items.filter((entry) => entry.sourceId === sources[index].id).forEach((entry) => { entry.sourceId = null; });
        sources.splice(index, 1);
        return route.fulfill({ status: 204 });
      }
    }
    if (path === '/api/email/alias') return json({ address: alias });
    if (path === '/api/email/alias/regenerate') { alias = 'updated@example.invalid'; return json({ address: alias }); }
    if (path === '/api/books/upload') { upload = req; return json({ id: 'pdf' }); }
    if (path === '/api/books/import') { imported = req.postDataJSON(); return json({ id: 'epub' }); }
    const [, , , id, action] = path.split('/');
    const item = items.find((entry) => entry.id === id);
    if (action === 'file') return route.fulfill({ body: id === 'pdf' ? pdf() : epub() });
    if (action === 'progress') { progress.set(id, req.postDataJSON()); return json(progress.get(id)); }
    if (item) return json({ ...item, filename: 'book.' + item.kind, hasCover: false, ...progress.get(id) });
    return route.fulfill({ status: 404 });
  });
  await page.goto(base);
  return { page, items, sources, progress, requests, fonts, patches, markAll, listQueries, sourceWrites, upload: () => upload, imported: () => imported, opml: () => opml };
}

test('saved article images send only the Reader origin', async (t) => {
  const article = { ...baseItem, id: 'photo', kind: 'web', title: 'Photo story', url: 'https://example.org/story' };
  const { page, items } = await fixture(t, undefined, { extraItems: [article] });
  const origin = new URL(page.url()).origin;
  const sources = ['https://images.example.invalid/photo.svg', origin + '/photo.svg'];
  items.find((item) => item.id === article.id).html = sources.map((src) => '<img src="' + src + '" referrerpolicy="no-referrer">').join('');
  await page.evaluate(() => history.replaceState(null, '', '/reader?item=photo'));
  await page.route('**/photo.svg', (route) => route.fulfill({
    contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="42" height="30"/>',
  }));
  const requests = sources.map((src) => page.waitForRequest(src));
  await page.getByRole('button', { name: /Photo story/ }).click();
  for (const request of await Promise.all(requests)) assert.equal(request.headers().referer, origin + '/');
  const widths = await page.locator('.article-body img').evaluateAll((images) => Promise.all(images.map(async (img) => {
    await img.decode();
    return img.naturalWidth;
  })));
  assert.deepEqual(widths, [42, 42]);
});

test('saved article images rejected with a Referer load after retrying without it', async (t) => {
  const sources = ['https://images.example.invalid/river.svg', 'https://images.example.invalid/bridge.svg'];
  const article = { ...baseItem, id: 'photo', kind: 'web', title: 'Photo story', url: 'https://example.org/story',
    html: sources.map((src) => '<img src="' + src + '">').join(''),
  };
  const { page } = await fixture(t, undefined, { extraItems: [article] });
  const origin = new URL(page.url()).origin;
  const referers = new Map(sources.map((src) => [src, []]));
  await page.route('https://images.example.invalid/*.svg', (route) => {
    const request = route.request();
    const referer = request.headers().referer;
    referers.get(request.url()).push(referer);
    if (referer) return route.fulfill({ status: 403 });
    return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="42" height="30"/>' });
  });
  await page.getByRole('button', { name: /Photo story/ }).click();
  await page.waitForFunction(() => {
    const images = [...document.querySelectorAll('.article-body img')];
    return images.length === 2 && images.every((img) => img.naturalWidth === 42);
  });
  assert.deepEqual([...referers.values()], [[origin + '/', undefined], [origin + '/', undefined]]);
});

test('PDF upload, page resume and EPUB import, rendering and in-paragraph resume', async (t) => {
  const { page, progress, requests, upload, imported } = await fixture(t);
  await page.getByRole('complementary').getByRole('button', { name: 'Add a book' }).click();
  await page.locator('input[type=file]').setInputFiles({ name: 'notapdf', mimeType: 'application/pdf', buffer: pdf() });
  await page.getByRole('button', { name: 'Upload book' }).click();
  await page.getByText('Choose a PDF or EPUB file.').waitFor();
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

test('Sources discovery, title-only retry, OPML, and newsletter address', async (t) => {
  const url = 'https://example.invalid/website';
  let finishDiscovery;
  const discovery = new Promise((resolve) => { finishDiscovery = resolve; });
  let titleAttempts = 0;
  const { page, sources, sourceWrites, opml } = await fixture(t, undefined, { beforeSourceWrite: async ({ method, body }) => {
    if (method === 'POST' && body.url !== url) return 'No feed found';
    if (method === 'POST') await discovery;
    if (method === 'PATCH' && ++titleAttempts === 1) return 'Title could not be saved';
  } });
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const nav = page.getByRole('complementary', { name: 'Library navigation' });
  const dialog = page.getByRole('dialog');
  await nav.getByRole('button', { name: 'Add a source' }).click();
  await dialog.getByRole('button', { name: 'Newsletters' }).click();
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
  assert.equal(await dialog.getByRole('textbox', { name: 'Inbound email address' }).inputValue(), 'reader@example.invalid');
  await dialog.getByRole('button', { name: 'Copy address' }).click();
  await dialog.getByRole('button', { name: 'Copied', exact: true }).waitFor();
  assert.equal(await clipboard(), 'reader@example.invalid');
  assert.equal(await dialog.getByText('Regenerate address').count(), 0);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });

  await nav.getByRole('button', { name: 'Manage sources' }).click();
  const manage = page.getByRole('main', { name: 'Sources' });
  await manage.getByRole('button', { name: 'Add', exact: true }).click();
  await dialog.getByLabel('Website or RSS URL').fill('https://example.invalid/missing');
  await dialog.getByRole('button', { name: 'Subscribe' }).click();
  await dialog.getByRole('alert').filter({ hasText: 'No feed found' }).waitFor();
  await dialog.getByLabel('Website or RSS URL').fill(url);
  await dialog.getByLabel('Title (optional)').fill('Custom RSS');
  await dialog.getByRole('button', { name: 'Subscribe' }).click();
  await dialog.getByRole('status').filter({ hasText: 'Finding and subscribing' }).waitFor();
  finishDiscovery();
  await dialog.getByRole('alert').filter({ hasText: 'Feed subscribed' }).waitFor();
  assert.equal(await dialog.getByRole('button', { name: 'Subscribe' }).count(), 0);
  assert.equal(sources.find(({ id }) => id === 'new-rss').title, 'Discovered RSS');
  await dialog.getByRole('button', { name: 'Retry title' }).click();
  await manage.getByRole('button', { name: /Custom RSS example.invalid/ }).waitFor();
  assert.deepEqual(sourceWrites, [
    { path: '/api/feeds', method: 'POST', body: { url: 'https://example.invalid/missing' } },
    { path: '/api/feeds', method: 'POST', body: { url } },
    { path: '/api/feeds/new-rss', method: 'PATCH', body: { title: 'Custom RSS' } },
    { path: '/api/feeds/new-rss', method: 'PATCH', body: { title: 'Custom RSS' } },
  ]);
  await page.getByRole('button', { name: 'Open', exact: true }).click();
  const list = page.getByRole('region', { name: 'Reading list' });
  await list.getByRole('heading', { name: 'Custom RSS' }).waitFor();
  await nav.getByRole('button', { name: 'Manage sources' }).click();

  const file = '<opml version="2.0"><body/></opml>';
  await manage.getByRole('button', { name: 'Sources actions' }).click();
  const choosing = page.waitForEvent('filechooser');
  await manage.getByRole('menuitem', { name: 'Import OPML' }).click();
  await (await choosing).setFiles({ name: 'feeds.opml', mimeType: 'text/xml', buffer: Buffer.from(file) });
  await page.getByRole('status').filter({ hasText: 'Imported 1 feed.' }).waitFor();
  await manage.getByRole('tab', { name: 'RSS 2', exact: true }).waitFor();
  assert.equal(opml(), file);
  const download = page.waitForEvent('download');
  await manage.getByRole('button', { name: 'Sources actions' }).click();
  await manage.getByRole('menuitem', { name: 'Export OPML' }).click();
  assert.ok((await download).suggestedFilename().endsWith('.opml'));

  await manage.getByRole('tab', { name: 'Newsletters 1', exact: true }).click();
  const address = manage.getByRole('textbox', { name: 'Inbound email address' });
  assert.equal(await address.inputValue(), 'reader@example.invalid');
  await manage.getByRole('button', { name: 'Copy address' }).click();
  await manage.getByRole('button', { name: 'Copied', exact: true }).waitFor();
  assert.equal(await clipboard(), 'reader@example.invalid');
  await manage.getByRole('button', { name: 'Newsletter actions' }).click();
  await manage.getByRole('menuitem', { name: 'Regenerate address' }).click();
  await dialog.getByText(/current address will stop accepting mail/).waitFor();
  await dialog.getByRole('button', { name: 'Regenerate address', exact: true }).click();
  await manage.locator('input[value="updated@example.invalid"]').waitFor();
  await nav.getByText('Newsletters', { exact: true }).click();
  assert.equal(await nav.getByRole('button', { name: 'Newsletter source', exact: true }).count(), 0);
  await nav.getByRole('button', { name: 'Copy newsletter address' }).click();
  await page.getByText('Address copied.', { exact: true }).waitFor();
  assert.equal(await clipboard(), 'updated@example.invalid');
});

test('Sources menus share actions and keep saved articles when unsubscribing', async (t) => {
  const { page, items, sourceWrites, markAll } = await fixture(t, undefined, { extraSources: [rssSource], extraItems: [rssArticle] });
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  const nav = page.getByRole('complementary', { name: 'Library navigation' });
  const menu = page.getByRole('menu');
  const dialog = page.getByRole('dialog');
  await nav.getByRole('button', { name: 'RSS source', exact: true }).click({ button: 'right' });
  await menu.getByRole('menuitem', { name: 'Copy URL' }).click();
  await page.getByText('RSS URL copied.').waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), rssSource.address);
  await nav.getByRole('button', { name: 'RSS source', exact: true }).click();
  const list = page.getByRole('region', { name: 'Reading list' });
  const trigger = list.getByRole('button', { name: 'Actions for RSS source' });
  await list.getByRole('button', { name: 'RSS article', exact: true }).waitFor();
  await trigger.press('Enter');
  await page.waitForFunction(() => document.activeElement?.textContent === 'Rename');
  await page.keyboard.press('ArrowDown');
  await page.waitForFunction(() => document.activeElement?.textContent === 'Auto-inbox');
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Actions for RSS source');
  await trigger.click();
  await menu.getByRole('menuitemcheckbox', { name: 'Full content' }).click();
  assert.equal(await menu.getByRole('menuitemcheckbox', { name: 'Full content' }).getAttribute('aria-checked'), 'true');
  await menu.getByRole('menuitem', { name: 'Mark all read' }).click();
  await page.getByText('1 item marked as read.').waitFor();
  assert.deepEqual(markAll, [{ sourceId: 'rss' }]);
  await trigger.click();
  await menu.getByRole('menuitem', { name: 'Rename' }).click();
  const manage = page.getByRole('main', { name: 'Sources' });
  const title = manage.getByRole('textbox', { name: 'Source title' });
  await title.fill('Reading list rename');
  await title.press('Enter');
  await manage.getByRole('button', { name: /Reading list rename example.invalid/ }).waitFor();
  const actions = manage.getByRole('button', { name: 'Actions for Reading list rename' });
  await actions.click();
  await menu.getByRole('menuitem', { name: 'Unsubscribe' }).click();
  await dialog.getByText(/Your saved articles will be kept/).waitFor();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await actions.click();
  await menu.getByRole('menuitem', { name: 'Unsubscribe' }).click();
  await dialog.getByRole('button', { name: 'Unsubscribe', exact: true }).click();
  await manage.getByRole('tab', { name: 'RSS 0', exact: true }).waitFor();
  assert.deepEqual(sourceWrites, [
    { path: '/api/feeds/rss', method: 'PATCH', body: { fetchFullContent: true } },
    { path: '/api/feeds/rss', method: 'PATCH', body: { title: 'Reading list rename' } },
    { path: '/api/feeds/rss', method: 'DELETE', body: null },
  ]);
  await manage.getByRole('button', { name: 'Back to reading' }).click();
  await list.getByRole('heading', { name: 'Feed', exact: true }).waitFor();
  await list.getByRole('button', { name: 'RSS article' }).waitFor();
  assert.ok(items.some(({ id }) => id === rssArticle.id));
});

test('incoming newsletters preserve their layout and surface new items as they arrive', async (t) => {
  const { page, items } = await fixture(t);
  await page.getByRole('button', { name: 'Newsletter source', exact: true }).click();
  await page.getByRole('button', { name: /Newsletter example/ }).click();
  assert.equal(await page.getByText('Newsletter layout').locator('xpath=ancestor::table').evaluate((table) => getComputedStyle(table).display), 'table');
  assert.equal(await page.locator('.newsletter img').getAttribute('referrerpolicy'), 'no-referrer');
  assert.equal(await page.getByRole('link', { name: 'Confirm subscription' }).getAttribute('href'), 'https://example.invalid/confirm');
  items.push({ ...newsletter, id: 'later-news', title: 'New ready item' });
  await page.getByRole('button', { name: /New ready item/ }).waitFor({ timeout: 8000 });
  assert.doesNotMatch(await page.getByRole('button', { name: /Newsletter example/ }).textContent(), /Unread/);
});

test('Back to reading restores source filters, selection and both scroll positions', async (t) => {
  const feature = { ...rssArticle, id: 'feature', title: 'Selected feature', isRead: true, markdown: 'Long-form reading text. '.repeat(2000) };
  const stories = Array.from({ length: 30 }, (_, i) => ({ ...rssArticle, id: 'story-' + i, title: 'Feature ' + i, isRead: true }));
  const { page } = await fixture(t, { width: 1440, height: 900 }, { extraSources: [rssSource], extraItems: [feature, ...stories] });
  const nav = page.getByRole('complementary', { name: 'Library navigation' });
  const list = page.getByRole('region', { name: 'Reading list' });
  const reader = page.getByRole('main', { name: 'Reader' });
  await nav.getByRole('button', { name: 'RSS source', exact: true }).click();
  const search = nav.getByRole('searchbox', { name: 'Search this source' });
  await search.fill('feature');
  await list.getByRole('heading', { name: 'Search results' }).waitFor();
  const selected = list.getByRole('button', { name: 'Selected feature' });
  await selected.click();
  await reader.getByRole('heading', { name: 'Selected feature' }).waitFor();
  const rows = list.getByRole('list');
  const article = reader.getByLabel('Article content');
  const positions = await Promise.all([rows, article].map((pane) => pane.evaluate((el) => { el.scrollTop = 640; return el.scrollTop; })));
  assert.ok(positions.every((position) => position > 0));
  const manage = nav.getByRole('button', { name: 'Manage sources' });
  await manage.click();
  await page.getByRole('heading', { name: 'Sources', level: 1 }).waitFor();
  assert.equal(await list.count(), 0);
  assert.equal(await reader.count(), 0);
  await page.keyboard.press('e');
  await page.getByRole('button', { name: 'Back to reading' }).click();
  assert.equal(await search.inputValue(), 'feature');
  assert.equal(await selected.getAttribute('aria-current'), 'true');
  assert.deepEqual(await Promise.all([rows, article].map((pane) => pane.evaluate((el) => el.scrollTop))), positions);
  await page.waitForFunction(() => document.activeElement?.textContent === 'Manage sources');
});

test('mobile navigation opens a specific source and the reader', async (t) => {
  const { page } = await fixture(t, { width: 390, height: 844 });
  await page.getByRole('button', { name: 'Open navigation' }).click();
  await page.getByRole('button', { name: 'Newsletter source', exact: true }).click();
  await page.getByRole('button', { name: /Newsletter example/ }).click();
  await page.getByRole('heading', { name: 'Newsletter example' }).waitFor();
  await page.getByRole('button', { name: 'Back to list' }).click();
  await page.getByRole('heading', { name: 'Newsletter source' }).waitFor();
});

test('Inbox auto-reads newsletters but not books, and sorting persists', async (t) => {
  const { page, patches, listQueries } = await fixture(t);
  const list = page.getByRole('region', { name: 'Reading list' });
  const reader = page.getByRole('main', { name: 'Reader' });
  const nav = page.getByRole('complementary', { name: 'Library navigation' });
  const sort = list.getByLabel('Sort items');
  const rows = list.locator('li strong');

  await rows.last().waitFor();
  assert.equal(await sort.inputValue(), 'newest');
  assert.deepEqual(await rows.allTextContents(), ['Newsletter example', 'EPUB Test Book', 'PDF Test Book']);
  await sort.selectOption('oldest');
  await rows.last().waitFor();
  assert.deepEqual(await rows.allTextContents(), ['PDF Test Book', 'EPUB Test Book', 'Newsletter example']);
  await sort.selectOption('title');
  await rows.last().waitFor();
  assert.deepEqual(await rows.allTextContents(), ['EPUB Test Book', 'Newsletter example', 'PDF Test Book']);
  await page.reload();
  await rows.last().waitFor();
  assert.equal(await sort.inputValue(), 'title');
  assert.equal(listQueries.at(-1).get('sort'), 'title');
  assert.deepEqual(await rows.allTextContents(), ['EPUB Test Book', 'Newsletter example', 'PDF Test Book']);

  await list.getByRole('button', { name: /PDF Test Book/ }).click();
  await reader.getByRole('button', { name: 'Mark read', exact: true }).waitFor();
  await list.getByRole('button', { name: /Newsletter example/ }).click();
  await reader.getByRole('heading', { name: 'Newsletter example' }).waitFor();
  await reader.getByRole('button', { name: 'Mark unread', exact: true }).waitFor();
  assert.doesNotMatch(await list.getByRole('button', { name: /Newsletter example/ }).textContent(), /Unread/);
  assert.match(await list.getByRole('button', { name: /PDF Test Book/ }).textContent(), /Unread/);
  assert.deepEqual(patches, [{ id: 'email', isRead: true }]);
  await nav.getByRole('button', { name: 'Feed', exact: true }).click();
  await list.getByRole('button', { name: /Newsletter example/ }).click();
  await reader.getByRole('button', { name: 'Mark unread', exact: true }).waitFor();
  assert.equal(listQueries.at(-1).get('sort'), 'title');
  await nav.getByRole('button', { name: 'Newsletter source', exact: true }).click();
  await list.getByRole('button', { name: /Newsletter example/ }).waitFor();
  assert.equal(listQueries.at(-1).get('sourceId'), 'email');
  assert.equal(listQueries.at(-1).get('sort'), 'title');
  await nav.getByRole('button', { name: 'Inbox' }).click();
  await list.getByRole('button', { name: /PDF Test Book/ }).click();
  assert.equal(await list.getByRole('button', { name: /Newsletter example/ }).count(), 0);
  await reader.getByRole('button', { name: 'Archive' }).click();
  await list.getByRole('button', { name: /PDF Test Book/ }).waitFor({ state: 'detached' });
  assert.deepEqual(patches.at(-1), { id: 'pdf', location: 'archive' });
  await nav.getByRole('button', { name: 'Archive' }).click();
  await list.getByRole('button', { name: /PDF Test Book/ }).waitFor();
  assert.equal(listQueries.at(-1).get('sort'), 'title');
  await nav.getByRole('button', { name: 'Later' }).click();
  await list.getByText('No items here').waitFor();
  assert.equal(listQueries.at(-1).get('sort'), 'title');
});

test('paging reaches older items and returns to the first page', async (t) => {
  const extraItems = Array.from({ length: 50 }, (_, i) => ({ ...baseItem, kind: 'web', id: String(i), title: 'Link ' + i }));
  const { page, listQueries } = await fixture(t, undefined, { extraItems });
  const inbox = page.getByRole('complementary').getByRole('button', { name: 'Inbox' });
  await page.getByText('50 unread', { exact: true }).waitFor();
  assert.equal(await inbox.textContent(), 'Inbox');
  await page.getByRole('button', { name: 'Next page' }).click();
  await page.getByRole('button', { name: /PDF Test Book/ }).waitFor();
  assert.equal(listQueries.at(-1).get('offset'), '50');
  assert.equal(await inbox.textContent(), 'Inbox');
  await page.getByRole('button', { name: 'Previous page' }).click();
  await page.getByRole('button', { name: /Link 49/ }).waitFor();
  assert.equal(listQueries.at(-1).get('offset'), '0');
});

test('paging past auto-read rows does not skip the next unread article', async (t) => {
  const articles = Array.from({ length: 50 }, (_, i) => ({ ...rssArticle, id: String(i), title: 'Story ' + i }));
  const { page } = await fixture(t, undefined, { extraItems: articles });
  await page.getByRole('button', { name: /Story 49/ }).click();
  await page.getByText('49 unread', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Next page' }).click();
  await page.getByRole('button', { name: /Newsletter example/ }).waitFor();
  await page.getByRole('button', { name: 'Previous page' }).click();
  await page.getByRole('button', { name: /Story 48/ }).waitFor();
  assert.equal(await page.getByRole('button', { name: /Story 49/ }).count(), 0);
});

test('RSS stays readable if automatic Full Content is blocked', async (t) => {
  const article = {
    ...rssArticle, isRead: true, url: 'https://example.invalid/story',
    html: '<p>Feed excerpt</p><img src="https://example.invalid/missing.png" alt="Missing image">',
  };
  const { page, items } = await fixture(t, { width: 1440, height: 900 }, { extraItems: [article], extraSources: [rssSource] });
  const current = items.find(({ id }) => id === article.id);
  const calls = [];
  await page.route('**/api/items/rss-article/full-content', (route) => {
    calls.push(route.request().postDataJSON());
    current.fullContentStatus = 'pending';
    return route.fulfill({ status: 202, json: current });
  });

  await page.getByRole('button', { name: 'Feed', exact: true }).click();
  await page.getByRole('button', { name: /RSS article/ }).click();
  const pending = page.getByText('Fetching full content...');
  await pending.waitFor({ timeout: 5000 });
  current.fullContentStatus = 'blocked';
  await pending.waitFor({ state: 'hidden', timeout: 6000 });
  assert.ok(await page.getByText('Feed excerpt').isVisible());
  assert.equal(await page.getByRole('button', { name: 'Full Content', exact: true }).getAttribute('aria-pressed'), 'false');
  assert.deepEqual(calls, [{ browserOnly: false }]);
});

for (const [device, width, height] of [['desktop', 1440, 900], ['mobile', 390, 844]]) {
  test('RSS broken images automatically load Full Content on ' + device, async (t) => {
    const site = 'https://example.invalid';
    const picture = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="45"><rect width="120" height="45" fill="teal"/></svg>';
    const article = {
      ...rssArticle, url: site + '/blog/river-walk/', title: '河岸散步 River walk',
      html: '<p>清晨的河岸。A quiet morning along the river.</p>' +
        '<p><a href="' + site + '/gallery"><img src="' + site + '/images/river.jpg" alt="清晨河景 Morning river"></a></p>' +
        '<p><img src="' + site + '/images/bridge.jpg" alt="橋上步道 Bridge path"></p>',
    };
    const { page, items } = await fixture(t, { width, height }, { extraItems: [article], extraSources: [rssSource] });
    const origin = new URL(page.url()).origin;
    const referers = { 'river.jpg': [], 'bridge.jpg': [] };
    await page.route(site + '/images/*.jpg', (route) => {
      const request = route.request();
      referers[request.url().split('/').at(-1)].push(request.headers().referer);
      return route.fulfill({ status: 404 });
    });
    await page.route(site + '/blog/river-walk/images/*.jpg', (route) => route.fulfill({ contentType: 'image/svg+xml', body: picture }));
    const current = items.find((item) => item.id === article.id);
    const calls = [];
    let finishMarkRead;
    const markingRead = new Promise((resolve) => { finishMarkRead = resolve; });
    await page.route('**/api/items/rss-article?fields=summary', async (route) => {
      await markingRead;
      await route.fallback();
    }, { times: 1 });
    await page.route('**/api/items/rss-article/full-content', (route) => {
      calls.push(route.request().postDataJSON());
      current.fullContentStatus = 'pending';
      return route.fulfill({ status: 202, json: current });
    });

    const retries = Promise.all(Object.keys(referers).map((name) => page.waitForResponse((response) =>
      response.url() === site + '/images/' + name && !response.request().headers().referer)));
    await page.getByRole('button', { name: /河岸散步/ }).click();
    const body = page.locator('.article-body');
    const failed = body.getByRole('img', { name: '清晨河景 Morning river' });
    const toggle = page.getByRole('button', { name: 'Full Content', exact: true });
    await failed.waitFor();
    await retries;
    await page.waitForFunction(() => Array.from(document.querySelectorAll('.article-body img'))
      .every((img) => img.complete && img.naturalWidth === 0));
    assert.deepEqual(referers, { 'river.jpg': [origin + '/', undefined], 'bridge.jpg': [origin + '/', undefined] });
    assert.ok(await toggle.isDisabled());
    assert.deepEqual(calls, []);
    finishMarkRead();

    await page.getByText('Fetching full content...').waitFor({ timeout: 5000 });
    assert.ok(await body.getByText('A quiet morning along the river.', { exact: false }).isVisible());
    assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
    assert.equal(await body.getByRole('button', { name: 'Try Full Content' }).count(), 0);
    if (process.env.SNATCH_SCREENSHOTS) await page.screenshot({ path: process.env.SNATCH_SCREENSHOTS + '/' + device + '-rss-broken-images.png' });

    current.fullHtml = current.html.replaceAll(site + '/images/', article.url + 'images/');
    current.fullContentStatus = 'ready';
    await page.waitForFunction(() => document.querySelectorAll('.article-body img').length === 2 &&
      Array.from(document.querySelectorAll('.article-body img')).every((img) => img.naturalWidth > 0), null, { timeout: 6000 });
    assert.deepEqual(calls, [{ browserOnly: false }]);
    assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
    if (process.env.SNATCH_SCREENSHOTS) await page.screenshot({ path: process.env.SNATCH_SCREENSHOTS + '/' + device + '-rss-recovered-images.png' });
    await toggle.click();
    await failed.waitFor();
    await page.waitForFunction(() => Array.from(document.querySelectorAll('.article-body img'))
      .every((img) => img.complete && img.naturalWidth === 0));
    assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
    assert.deepEqual(calls, [{ browserOnly: false }]);
  });

  test('RSS Full Content caches the article and retries with the browser on ' + device, async (t) => {
    const article = { ...rssArticle, title: '沿著河岸散步', url: 'https://journal.example.org/walk', html: '<p>清晨的河岸，只有自行車與鳥鳴。這是本週的散步筆記。</p>' };
    const web = { ...baseItem, id: 'web', kind: 'web', title: 'Field notes', url: 'https://example.org' };
    const second = { ...article, id: 'second', title: '河畔日記', html: '<p>Next feed excerpt</p>', fullContentStatus: 'ready', fullHtml: '<p>Cached story</p>' };
    const { page, items } = await fixture(t, { width, height }, { ai: true, extraItems: [web, second, article], extraSources: [rssSource] });
    const current = items.find((item) => item.id === article.id);
    const calls = [];
    await page.route('**/api/items/rss-article/full-content', (route) => {
      calls.push(route.request().postDataJSON());
      current.fullContentStatus = 'pending';
      return route.fulfill({ status: 202, json: current });
    });
    const button = (name) => page.getByRole('button', { name, exact: true });
    const toggle = button('Full Content');
    const retry = button('Re-fetch with browser');
    const responses = [
      { json: { summary: null, tags: [], pending: true } },
      { status: 503, json: { error: 'Temporarily unavailable' } },
    ];
    await page.route('**/api/ai/items/rss-article', (route) => {
      if (current.fullContentStatus !== 'ready') return route.fulfill({ json: { summary: 'Feed summary', tags: ['excerpt'] } });
      return route.fulfill(responses.shift() ?? { json: { summary: 'Full story summary', tags: ['river'] } });
    });
    const capture = async (mode) => {
      if (process.env.SNATCH_SCREENSHOTS) await page.screenshot({ path: process.env.SNATCH_SCREENSHOTS + '/' + device + '-' + mode + '.png' });
    };
    const search = page.getByRole('searchbox', { name: 'Search your library' });
    const theme = page.getByRole('dialog').getByLabel('Theme');
    const articleRow = page.getByRole('button', { name: /沿著河岸/ });
    for (const [appearance, mode] of [['Kami', 'light'], ['Kami Dark', 'dark']]) {
      if (device === 'mobile') await button('Open navigation').press('Enter');
      await button('Settings').press('Enter');
      await theme.selectOption(appearance);
      const dialog = page.getByRole('dialog', { name: 'Settings' });
      await dialog.getByLabel('Chat model').waitFor();
      assert.ok(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth));
      await capture(mode + '-settings-ai');
      await page.keyboard.press('Escape');
      if (device === 'mobile') await page.keyboard.press('Escape');
      await page.keyboard.press('/');
      await search.waitFor();
      await page.waitForFunction(() => document.activeElement?.matches('input[type=search]:focus-visible'));
      await articleRow.waitFor();
      await capture(mode + '-list');
      await articleRow.click();
      await page.getByText(/清晨的河岸/).waitFor();
      assert.ok(await page.locator('.reading-scroll').evaluate((el) => el.scrollWidth <= el.clientWidth));
      await capture(mode + '-reader');
      if (device === 'mobile' && mode === 'light') {
        await button('Back to list').click();
        await page.locator('h1:focus').waitFor();
      }
    }
    await page.getByText(/清晨的河岸/).waitFor();
    assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
    await capture('feed');

    await page.getByText('Feed summary').waitFor();
    await button('Tags').press('Enter');
    await page.getByText('excerpt', { exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await toggle.press('Enter');
    await page.getByText('Fetching full content...').waitFor();
    await page.getByText('Feed summary').waitFor();
    current.fullHtml = '<p>天剛亮，我從橋下出發。穿過蘆葦叢，河面映著第一班列車的燈光。</p><h2>Morning light</h2><p>By the time I reached the bend, the mist had lifted. A heron stood perfectly still in the shallows.</p><button aria-label="Unsafe control"></button>';
    current.fullContentStatus = 'ready';
    current.fullMarkdown = 'Morning light';
    await page.getByText('Morning light').waitFor();
    await page.getByText('Preparing AI results...').waitFor();
    assert.equal(await page.getByText('Full story summary').count(), 0);
    await page.getByText('Full story summary').waitFor({ timeout: 6000 });
    await button('Tags').click();
    await page.getByText('river', { exact: true }).waitFor();
    assert.equal(await page.getByText('Feed summary').count(), 0);
    assert.equal(await page.getByText('excerpt', { exact: true }).count(), 0);
    await page.keyboard.press('Escape');
    await capture('full-ai');
    await page.route('**/api/items/rss-article/full-content', (route) => {
      current.fullMarkdown = 'Revised morning light';
      return route.fulfill({ status: 202, json: { ...current, fullContentStatus: 'pending' } });
    }, { times: 1 });
    await page.route('**/api/ai/items/rss-article', (route) => route.fulfill({ json: { summary: null, tags: [] } }));
    await retry.click();
    await page.getByText('Full story summary').waitFor({ state: 'detached' });
    await page.getByText('Morning light').waitFor();
    assert.equal(await button('Unsafe control').count(), 0);
    assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
    await capture('full');
    await toggle.click();
    await page.getByText(/清晨的河岸/).waitFor();
    await toggle.click();
    await page.getByText('Morning light').waitFor();
    assert.deepEqual(calls, [{ browserOnly: false }]);
    await page.route('**/api/ai/items/rss-article', (route) => route.fulfill({
      json: { summary: current.fullContentStatus === 'blocked' ? 'Fallback summary' : null, tags: [] },
    }));
    await retry.click();
    await page.getByText('Fetching full content...').waitFor();
    await button('Summarize').waitFor();
    current.fullContentStatus = 'blocked';
    await page.getByText(/Showing the last saved copy/).waitFor();
    await page.getByText('Fallback summary').waitFor({ timeout: 3000 });
    await page.getByText('Morning light').waitFor();
    await toggle.click();
    await page.getByText(/清晨的河岸/).waitFor();
    await toggle.click();
    await retry.click();
    await page.getByText('Fetching full content...').waitFor();
    assert.deepEqual(calls, [{ browserOnly: false }, { browserOnly: true }, { browserOnly: true }]);
    if (device === 'mobile') await button('Back to list').click();
    await page.getByRole('button', { name: /河畔日記/ }).click();
    await page.getByText('Cached story').waitFor();
    assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
    await toggle.click();
    await page.getByText('Next feed excerpt').waitFor();
    assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
    if (device === 'mobile') await button('Back to list').click();
    await page.getByRole('button', { name: /Field notes/ }).click();
    await retry.waitFor();
    assert.equal(await toggle.count(), 0);
    const request = page.waitForRequest('**/api/items/web/refetch');
    await retry.click();
    assert.equal((await request).method(), 'POST');
  });

  test('Sources filters and independent writes on ' + device, async (t) => {
    let release;
    let rejected = false;
    const delayed = new Promise((resolve) => { release = resolve; });
    const { page, requests, sourceWrites } = await fixture(t, { width, height }, {
      extraSources: [rssSource, { ...rssSource, id: 'notes', title: '島嶼閱讀筆記', address: 'https://notes.example.invalid/blog/atom', autoInbox: true },
        { ...rssSource, id: 'journal', title: 'The Weekend Journal', address: 'https://journal.example.invalid/feed', fetchFullContent: true }],
      beforeSourceWrite: async ({ path, body }) => {
        if (path === '/api/feeds/rss' && body.autoInbox && !rejected) {
          rejected = true;
          await delayed;
          return 'Unable to save the change';
        }
      },
    });
    const navButton = page.getByRole('button', { name: 'Open navigation' });
    if (device === 'mobile') await navButton.press('Enter');
    await page.getByRole('button', { name: 'Manage sources' }).click();
    const manage = page.getByRole('main', { name: 'Sources' });
    const row = (title) => manage.getByRole('listitem').filter({ has: page.getByText(title, { exact: true }) });
    const search = manage.getByRole('searchbox');
    const all = manage.getByRole('tab', { name: 'All 4' });
    await all.waitFor();
    assert.equal(await page.getByRole('region', { name: 'Reading list' }).count(), 0);
    if (device === 'mobile') {
      await navButton.click();
      await page.keyboard.press('Escape');
      await navButton.waitFor();
      await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Open navigation');
    }
    await search.fill('/blog/atom');
    await row('島嶼閱讀筆記').waitFor();
    assert.equal(await manage.getByRole('listitem').count(), 1);
    await search.fill('weekend');
    await row('The Weekend Journal').waitFor();
    assert.equal(await manage.getByRole('listitem').count(), 1);
    await search.clear();
    const filters = manage.getByRole('group', { name: 'Filter sources' });
    await filters.getByRole('button', { name: 'Full content' }).click();
    assert.equal(await manage.getByRole('listitem').count(), 1);
    await row('The Weekend Journal').waitFor();
    await filters.getByRole('button', { name: 'Full content' }).click();
    await filters.getByRole('button', { name: 'Auto-inbox' }).click();
    assert.equal(await manage.getByRole('listitem').count(), 1);
    await row('島嶼閱讀筆記').waitFor();
    await filters.getByRole('button', { name: 'Auto-inbox' }).click();
    await all.press('End');
    await manage.getByRole('tab', { name: 'Newsletters 1', selected: true }).waitFor();
    assert.equal(await row('Newsletter source').getByRole('switch', { name: 'Full content' }).count(), 0);
    await all.click();

    const getCount = (path) => requests.filter((url) => new URL(url).pathname === path).length;
    const feedGets = getCount('/api/feeds');
    const tagsGets = getCount('/api/tags');
    const auto = row('RSS source').getByRole('switch', { name: 'Auto-inbox' });
    await auto.click();
    await row('RSS source').getByRole('status').filter({ hasText: 'Saving...' }).waitFor();
    assert.equal(await auto.isChecked(), true);
    const full = row('島嶼閱讀筆記').getByRole('switch', { name: 'Full content' });
    const fullResponse = page.waitForResponse('**/api/feeds/notes');
    await full.click();
    await fullResponse;
    assert.equal(await full.isChecked(), true);
    release();
    await row('RSS source').getByRole('alert').filter({ hasText: 'Unable to save the change' }).waitFor();
    assert.equal(await auto.isChecked(), false);
    const retry = page.waitForResponse('**/api/feeds/rss');
    await row('RSS source').getByRole('button', { name: 'Retry', exact: true }).click();
    await retry;
    assert.equal(await auto.isChecked(), true);
    assert.deepEqual(sourceWrites, [
      { path: '/api/feeds/rss', method: 'PATCH', body: { autoInbox: true } },
      { path: '/api/feeds/notes', method: 'PATCH', body: { fetchFullContent: true } },
      { path: '/api/feeds/rss', method: 'PATCH', body: { autoInbox: true } },
    ]);

    await row('RSS source').getByRole('button', { name: 'Rename RSS source', exact: true }).click();
    const title = manage.getByRole('textbox', { name: 'Source title' });
    await title.fill('Discarded name');
    await title.press('Escape');
    await row('RSS source').waitFor();
    assert.equal(sourceWrites.length, 3);
    await row('RSS source').getByRole('button', { name: 'Rename RSS source', exact: true }).click();
    await title.fill('RSS reading group');
    const rename = page.waitForResponse('**/api/feeds/rss');
    await search.focus();
    await rename;
    await row('RSS reading group').waitFor();
    assert.deepEqual(sourceWrites.at(-1), { path: '/api/feeds/rss', method: 'PATCH', body: { title: 'RSS reading group' } });
    assert.equal(getCount('/api/feeds'), feedGets);
    assert.equal(getCount('/api/tags'), tagsGets);
    assert.equal(await manage.evaluate((el) => el.clientWidth === el.scrollWidth), true);
    if (process.env.SNATCH_SCREENSHOTS) await page.screenshot({ path: process.env.SNATCH_SCREENSHOTS + '/' + device + '-sources.png' });
    await manage.getByRole('button', { name: /RSS reading group example.invalid/ }).click();
    await page.getByRole('region', { name: 'Reading list' }).getByRole('heading', { name: 'RSS reading group' }).waitFor();
  });
}

test('opening RSS marks it read once and keeps the Inbox reader open', async (t) => {
  const webArticle = { ...baseItem, id: 'web-article', kind: 'web', title: 'Saved web article', sourceId: null };
  const article = { ...rssArticle, html: '<p>Full RSS text</p>' };
  const { page, patches, requests, listQueries } = await fixture(t, undefined, { extraItems: [webArticle, article], extraSources: [rssSource] });
  const list = page.getByRole('region', { name: 'Reading list' });
  const reader = page.getByRole('main', { name: 'Reader' });
  const rss = list.getByRole('button', { name: /RSS article/ });
  const markUnread = reader.getByRole('button', { name: 'Mark unread', exact: true });
  const markRead = reader.getByRole('button', { name: 'Mark read', exact: true });

  await rss.waitFor();
  assert.equal(listQueries.at(-1).get('fields'), 'summary');
  const start = requests.length;
  await rss.click();
  await markUnread.waitFor();
  assert.equal(await rss.count(), 1);
  assert.equal(await rss.getAttribute('aria-current'), 'true');
  assert.doesNotMatch(await rss.textContent(), /Unread/);
  await reader.getByText('Full RSS text').waitFor();
  const paths = requests.slice(start).map((url) => new URL(url).pathname + new URL(url).search);
  assert.deepEqual(paths.filter((path) => /^\/api\/(items|tags|feeds)/.test(path)), [
    '/api/items/rss-article', '/api/items/rss-article?fields=summary',
  ]);
  await reader.getByRole('heading', { name: 'RSS article' }).waitFor();
  await markUnread.click();
  await markRead.waitFor();
  await rss.getByText('Unread', { exact: true }).waitFor();
  await rss.click();
  await markRead.waitFor();

  await list.getByRole('button', { name: /Saved web article/ }).click();
  await reader.getByRole('heading', { name: 'Saved web article' }).waitFor();
  await markRead.waitFor();
  assert.deepEqual(patches, [{ id: 'rss-article', isRead: true }, { id: 'rss-article', isRead: false }]);

  const nav = page.getByRole('complementary', { name: 'Library navigation' });
  await nav.getByRole('button', { name: 'RSS source', exact: true }).click();
  await rss.waitFor();
  await page.keyboard.press('j');
  await reader.getByRole('heading', { name: 'RSS article' }).waitFor();
  await markUnread.waitFor();
  await rss.getByText('Unread', { exact: true }).waitFor({ state: 'detached' });
  assert.deepEqual(patches, [{ id: 'rss-article', isRead: true }, { id: 'rss-article', isRead: false }, { id: 'rss-article', isRead: true }]);
});

test('Inbox keeps auto-read RSS and newsletter rows in order across navigation and polling until leaving the list', async (t) => {
  const second = { ...newsletter, id: 'second', title: '另一封電子報', location: 'inbox' };
  const { page, items } = await fixture(t, { width: 1440, height: 900 }, {
    extraItems: [second, rssArticle], extraSources: [rssSource],
  });
  const list = page.getByRole('region', { name: 'Reading list' });
  const nav = page.getByRole('complementary', { name: 'Library navigation' });
  const rows = list.getByRole('listitem');
  const first = list.getByRole('button', { name: /RSS article/ });
  await first.click();
  await list.getByText('4 unread', { exact: true }).waitFor();
  await page.keyboard.press('j');
  await page.getByRole('heading', { name: second.title }).waitFor();
  await list.getByText('3 unread', { exact: true }).waitFor();
  await page.keyboard.press('k');
  await page.getByRole('heading', { name: rssArticle.title }).waitFor();
  items.find((item) => item.id === newsletter.id).title = 'Updated newsletter';
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Back to list' }).click();
  await list.getByText('Updated newsletter').waitFor();
  await page.setViewportSize({ width: 1440, height: 900 });
  assert.equal(await first.getAttribute('aria-current'), 'true');
  assert.match(await rows.nth(0).textContent(), /RSS article/);
  assert.match(await rows.nth(1).textContent(), /另一封電子報/);
  assert.equal(await rows.getByText('Unread', { exact: true }).count(), 3);

  await nav.getByRole('button', { name: 'Feed', exact: true }).click();
  await list.getByRole('heading', { name: 'Feed' }).waitFor();
  await first.waitFor();
  assert.doesNotMatch(await first.textContent(), /Unread/);
  await nav.getByRole('button', { name: 'Inbox' }).click();
  await list.getByText('3 unread', { exact: true }).waitFor();
  assert.equal(await rows.count(), 3);
  assert.equal(await first.count(), 0);
});

test('Inbox polling keeps a retained middle row in its calendar group across a DST gap', async (t) => {
  const older = { ...rssArticle, id: 'older', title: 'Older', createdAt: '2024-03-30T12:00:00Z' };
  const middle = { ...rssArticle, id: 'middle', title: 'Middle', publishedAt: '2024-03-30T19:00:00Z' };
  const latest = { ...rssArticle, id: 'latest', title: 'Latest', createdAt: '2024-03-31T01:05:00Z' };
  const { page, items } = await fixture(t, undefined, { extraItems: [older, middle, latest] });
  const session = await page.context().newCDPSession(page);
  await session.send('Emulation.setTimezoneOverride', { timezoneId: 'America/Nuuk' });
  await page.clock.setFixedTime(new Date('2024-03-31T01:30:00Z'));
  await page.reload();
  const list = page.getByRole('region', { name: 'Reading list' });
  await list.getByRole('button', { name: 'Middle' }).click();
  await list.getByText('5 unread').waitFor();
  items.push({ ...latest, id: 'new', title: 'New' });
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await list.getByText('New', { exact: true }).waitFor();
  assert.deepEqual((await list.locator('li strong').allTextContents()).slice(0, 4), ['New', 'Latest', 'Middle', 'Older']);
  assert.deepEqual(await list.locator('h2').allTextContents(), ['Today', 'Yesterday']);
});

test('Unread uses filtered neighbors for toolbar and J/K navigation', async (t) => {
  const stories = ['Last', 'Read', 'First'].map((title) => ({
    ...baseItem, id: title, title, kind: 'web', location: 'feed', isRead: title === 'Read',
  }));
  const { page } = await fixture(t, undefined, { extraItems: stories });
  const list = page.getByRole('region', { name: 'Reading list' });
  const reader = page.getByRole('main');
  await page.getByRole('complementary').getByRole('button', { name: 'Feed', exact: true }).click();
  const read = list.getByRole('button', { name: 'Read', exact: true });
  await read.waitFor();
  await list.getByRole('button', { name: 'Unread', exact: true }).click();
  assert.equal(await read.count(), 0);
  await list.getByRole('button', { name: 'First', exact: true }).click();
  const first = reader.getByRole('heading', { name: 'First' });
  const last = reader.getByRole('heading', { name: 'Last' });
  await first.waitFor();
  await reader.getByRole('button', { name: 'Next item' }).click();
  await last.waitFor();
  await reader.getByRole('button', { name: 'Previous item' }).click();
  await first.waitFor();
  await page.keyboard.press('j');
  await last.waitFor();
  await page.keyboard.press('k');
  await first.waitFor();
  await list.getByRole('button', { name: 'All', exact: true }).click();
  await read.waitFor();
});

test('search sends a literal substring and displays title, URL and book author matches', async (t) => {
  const { page } = await fixture(t, undefined, { extraItems: [
    { ...baseItem, id: 'web', kind: 'web', title: 'Field notes', url: 'https://example.invalid/path%20_name' },
    { ...baseItem, id: 'other', kind: 'web', title: 'Unrelated', url: 'https://example.invalid/pathX20Yname', markdown: '/path%20_name' },
  ] });
  const search = page.getByRole('searchbox', { name: 'Search your library' });
  const list = page.getByRole('region', { name: 'Reading list' });
  const names = list.getByRole('listitem').locator('strong');
  await names.first().waitFor();
  await page.keyboard.press('/');
  await page.waitForFunction(() => document.activeElement?.matches('input[type=search]:focus-visible'));
  for (const [q, expected] of [
    ['EST BOOK', ['EPUB Test Book', 'PDF Test Book']],
    ['/PATH%20_N', ['Field notes']],
    ['st auth', ['EPUB Test Book', 'PDF Test Book']],
    ['Unrelated text', []],
  ]) {
    const response = page.waitForResponse((result) => {
      const url = new URL(result.url());
      return url.pathname === '/api/items' && url.searchParams.get('q') === q;
    });
    await search.fill(q);
    await response;
    if (expected.length) await names.first().waitFor();
    else await list.getByText('Try part of a title, URL, or book author name.').waitFor();
    assert.deepEqual(await names.allTextContents(), expected);
  }
});

test('Feed and source bulk read honor their scopes, refresh unread badges, and hide during search', async (t) => {
  const { promise, resolve } = Promise.withResolvers();
  t.after(resolve);
  const { page, markAll } = await fixture(t, undefined, {
    extraItems: [rssArticle, { ...newsletter, id: 'mail', title: 'Inbox newsletter', location: 'inbox' },
      { ...rssArticle, id: 'kept', title: 'RSS saved for later', location: 'later' },
      { ...rssArticle, id: 'archived', title: 'RSS archived', location: 'archive' }],
    extraSources: [rssSource], beforeMarkAll: () => promise,
  });
  const list = page.getByRole('region', { name: 'Reading list' });
  const nav = page.getByRole('complementary', { name: 'Library navigation' });
  const bulk = list.getByRole('button', { name: 'Mark all read', exact: true });
  const unread = list.getByRole('list').getByText('Unread', { exact: true });

  await nav.getByRole('button', { name: 'Feed', exact: true }).click();
  await unread.first().waitFor({ state: 'attached' });
  await bulk.click();
  await bulk.and(list.locator(':disabled')).waitFor();
  resolve();
  await page.getByRole('status').filter({ hasText: '2 items marked as read.' }).waitFor();
  await unread.first().waitFor({ state: 'detached' });
  assert.equal(await bulk.isDisabled(), true);
  assert.deepEqual(markAll, [{ location: 'feed' }]);

  await nav.getByRole('button', { name: 'RSS source', exact: true }).click();
  const later = list.getByRole('button', { name: /RSS saved for later/ });
  await later.getByText('Unread', { exact: true }).waitFor();
  assert.equal(await list.getByRole('button', { name: /RSS archived/ }).count(), 0);
  const search = page.getByRole('searchbox', { name: 'Search this source' });
  await search.fill('RSS');
  await list.getByRole('heading', { name: 'Search results' }).waitFor();
  await later.waitFor();
  assert.equal(await bulk.count(), 0);
  assert.equal(await list.getByRole('button', { name: /RSS archived/ }).count(), 0);
  await search.clear();
  await bulk.click();
  await page.getByRole('status').filter({ hasText: '1 item marked as read.' }).waitFor();
  await unread.first().waitFor({ state: 'detached' });
  assert.equal(await bulk.isDisabled(), true);
  assert.deepEqual(markAll, [{ location: 'feed' }, { sourceId: 'rss' }]);

  await nav.getByRole('button', { name: 'Newsletter source', exact: true }).click();
  await list.getByRole('button', { name: /Inbox newsletter/ }).getByText('Unread', { exact: true }).waitFor();
  assert.ok(await bulk.isVisible());
  await bulk.click();
  await unread.first().waitFor({ state: 'detached' });
  assert.equal(await bulk.isDisabled(), true);
  assert.deepEqual(markAll.at(-1), { sourceId: 'email' });
  await nav.getByRole('button', { name: 'Archive', exact: true }).click();
  await list.getByRole('button', { name: /RSS archived/ }).getByText('Unread', { exact: true }).waitFor();
  assert.equal(await bulk.count(), 0);
});

const background = (locator) => locator.evaluate((el) => getComputedStyle(el).backgroundColor);

test('reading panes keep dated previews and the selected article across viewport changes', async (t) => {
  const today = new Date();
  today.setHours(10, 42, 0, 0);
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const article = {
    ...rssArticle, title: '沿著舊鐵道，走進花蓮的清晨', url: 'https://example.invalid/hualien',
    publishedAt: today.toISOString(), preview: '天還沒亮，市場口的豆漿店已經開了。',
    html: '<p>天還沒亮，市場口的豆漿店已經開了。老闆把一張矮桌搬到騎樓下，桌腳在水泥地上拖出很長的一聲。</p>' +
      '<p>從花蓮舊站往海邊走，沿途還找得到幾段鐵軌。雨剛停，兩條細細的鋼線映著天色，在路口消失，又從下一條巷子裡冒出來。</p>' +
      '<h2>一條會轉彎的街</h2><p>我第一次注意到這裡的彎道，是在一間洗衣店門口。兩旁的房子順著弧線排開，連騎樓的柱子也跟著轉了個小小的角度。</p>',
  };
  const older = { ...baseItem, id: 'map', kind: 'web', title: 'A quieter kind of city map', url: 'https://example.invalid/map',
    createdAt: yesterday.toISOString(), preview: 'What changes when we draw a map by ear?' };
  const { page } = await fixture(t, { width: 1440, height: 900 }, {
    extraItems: [older, article], extraSources: [{ ...rssSource, title: '島嶼手帖' }],
  });
  const list = page.getByRole('region', { name: 'Reading list' });
  const reader = page.getByRole('main', { name: 'Reader' });
  await list.getByText('Today', { exact: true }).waitFor();
  await list.getByText('Yesterday', { exact: true }).waitFor();
  await list.getByText(article.preview).click();
  await reader.getByRole('heading', { name: article.title }).waitFor();
  await reader.getByRole('button', { name: 'Mark unread', exact: true }).waitFor();
  assert.equal(await list.getByText(article.preview).isVisible(), true);
  assert.equal((await page.getByRole('complementary').boundingBox()).width, 280);
  assert.equal((await list.boundingBox()).width, 420);
  const capture = async (name) => {
    if (process.env.SNATCH_SCREENSHOTS) await page.screenshot({ path: process.env.SNATCH_SCREENSHOTS + '/' + name + '.png' });
  };
  await capture('desktop-layout');
  await page.setViewportSize({ width: 390, height: 844 });
  await reader.getByRole('button', { name: 'Back to list' }).waitFor();
  await capture('mobile-article');
  await reader.getByRole('button', { name: 'Back to list' }).click();
  await list.getByText(article.preview).waitFor();
  await capture('mobile-list');
});

test('long Inbox stays within the viewport and scrolls inside each pane', async (t) => {
  const extraSources = Array.from({ length: 30 }, (_, i) => ({ ...rssSource, id: 'rss-' + i, title: '科技週報 ' + i }));
  const extraItems = Array.from({ length: 45 }, (_, i) => ({
    ...rssArticle, id: 'article-' + i, sourceId: extraSources[i % extraSources.length].id, title: 'Reading notes 閱讀筆記 ' + i,
  }));
  const { page } = await fixture(t, { width: 1440, height: 900 }, { extraSources, extraItems });
  await page.evaluate(() => localStorage.setItem('snatch:reader', JSON.stringify({ theme: 'Kami Dark' })));
  await page.reload();
  await page.getByText('科技週報 29', { exact: true }).first().waitFor();
  await page.getByText('Reading notes 閱讀筆記 0', { exact: true }).waitFor();

  for (const viewport of [{ width: 1440, height: 900 }, { width: 1024, height: 768 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport);
    const root = page.locator('html');
    assert.equal(await root.evaluate((el) => el.scrollHeight), viewport.height);
    assert.equal(await root.evaluate((el) => el.scrollWidth), viewport.width);
    assert.equal(await background(root), 'rgb(43, 39, 35)');
    assert.equal(await background(page.locator('body')), 'rgb(43, 39, 35)');
    const openNav = page.getByRole('button', { name: 'Open navigation' });
    const drawer = viewport.width < 1200;
    for (const pane of ['.rows', '.sidebar']) {
      if (drawer && pane === '.sidebar') await openNav.click();
      assert.ok(await page.locator(pane).evaluate((el) => {
        el.scrollTop = 0;
        el.scrollTop = el.scrollHeight;
        return el.scrollHeight > el.clientHeight && el.scrollTop > 0 &&
          el.lastElementChild.getBoundingClientRect().bottom <= el.getBoundingClientRect().bottom;
      }), pane);
    }
    if (drawer) {
      await page.keyboard.press('Escape');
      await page.locator('.sidebar').waitFor({ state: 'hidden' });
    }
  }
});

test('article code stands out from paper and scrolls within its block in every theme', async (t) => {
  const article = { ...baseItem, id: 'routes', kind: 'web', title: '讀懂 AWS 路由表', html:
    `<p>執行 <code>aws-routes.py</code>，找出符合指定區域的路由。</p>
<pre><code><span>def</span> routes(region):
    for route in routing_table:
        if route.region == region:
            print(route.destination, route.gateway, route.interface, route.availability_zone)</code></pre>
<p>Each <code>route</code> belongs to a <code>region</code>. A <code>/17</code> prefix covers half of a /16 network.</p>
<h3><code>aws ec2 describe-route-tables --region ap-east-2</code></h3>` };
  const { page } = await fixture(t, { width: 1440, height: 900 }, { extraItems: [article] });
  await page.getByRole('button', { name: /讀懂 AWS/ }).click();
  const reader = page.getByRole('main', { name: 'Reader' });
  const block = reader.locator('.article-body pre');
  const transparent = 'rgba(0, 0, 0, 0)';
  const settings = reader.getByRole('button', { name: 'Reading settings' });
  for (const theme of ['Kami', 'Light', 'Dark', 'Sepia', 'Kami Dark']) {
    await settings.click();
    await reader.getByLabel('Theme').selectOption(theme);
    await settings.click();
    const paper = await background(reader);
    for (const surface of [block, reader.locator('.article-body p code').first()]) {
      const color = await background(surface);
      assert.notEqual(color, transparent, theme);
      assert.notEqual(color, paper, theme);
    }
    const nested = await block.locator('code').evaluate((el) => {
      const css = getComputedStyle(el);
      return [css.backgroundColor, css.padding, css.borderWidth];
    });
    assert.deepEqual(nested, [transparent, '0px', '0px'], theme);
    const [padding, border, color, overflow] = await block.evaluate((el) => {
      const css = getComputedStyle(el);
      return [css.paddingTop, css.borderTopWidth, css.borderTopColor, css.overflowX];
    });
    assert.ok(parseFloat(padding) > 0 && parseFloat(border) > 0, theme);
    assert.notEqual(color, transparent, theme);
    assert.notEqual(color, await background(block), theme);
    assert.equal(overflow, 'auto', theme);
    if (process.env.SNATCH_SCREENSHOTS) {
      await page.screenshot({ path: process.env.SNATCH_SCREENSHOTS + '/code-' + theme.toLowerCase().replace(' ', '-') + '.png' });
    }
  }
  await page.setViewportSize({ width: 390, height: 844 });
  const gaps = await reader.locator('.article-body h3 code').evaluate((el) => {
    const range = document.createRange();
    range.selectNode(el);
    // The range includes the code boxes followed by their text fragments.
    const lines = [...range.getClientRects()].slice(0, el.getClientRects().length);
    return lines.slice(1).map((line, i) => line.top - lines[i].bottom);
  });
  assert.ok(gaps.length > 0, 'heading code must wrap');
  for (const gap of gaps) assert.ok(gap >= 0, `heading code line gap: ${gap}px`);
  if (process.env.SNATCH_SCREENSHOTS) await page.screenshot({ path: process.env.SNATCH_SCREENSHOTS + '/code-mobile.png' });
  assert.ok(await block.evaluate((el) => {
    el.scrollLeft = el.scrollWidth;
    return el.scrollLeft > 0 && el.getBoundingClientRect().right <= innerWidth;
  }));
});

test('Kami is the whole workspace default and themes persist across desktop and mobile panes', async (t) => {
  const { page, fonts } = await fixture(t);
  const nav = page.getByRole('complementary', { name: 'Library navigation' });
  const list = page.getByRole('region', { name: 'Reading list' });
  const reader = page.getByRole('main', { name: 'Reader' });
  const dialog = page.getByRole('dialog');
  const toolbar = reader.locator('.reader-toolbar');
  const chapterRoot = page.frameLocator('iframe[title="EPUB chapter"]').locator('html');

  await reader.getByRole('heading', { name: 'Choose something to read' }).waitFor();
  assert.equal(await background(nav), 'rgb(232, 230, 220)');
  assert.equal(await background(list), 'rgb(239, 238, 229)');
  assert.equal(await background(reader), 'rgb(245, 244, 237)');
  assert.equal(await nav.evaluate((el) => getComputedStyle(el).backgroundImage), 'none');
  assert.equal(await background(nav.getByRole('button', { name: 'Save a link' })), 'rgb(27, 54, 93)');
  await nav.getByRole('button', { name: 'Save a link' }).click();
  await dialog.waitFor();
  assert.equal(await background(dialog), 'rgb(245, 244, 237)');
  assert.equal(await dialog.evaluate((el) => getComputedStyle(el).boxShadow), 'none');
  await dialog.getByRole('button', { name: 'Close dialog' }).click();

  await list.getByRole('button', { name: /Newsletter example/ }).click();
  const body = reader.locator('.article-body');
  await body.waitFor();
  assert.deepEqual(await body.evaluate((el) => {
    const style = getComputedStyle(el);
    return [style.fontFamily.replaceAll('"', '').split(', '), style.fontWeight, style.fontSynthesis, style.lineHeight, style.letterSpacing];
  }), [['Source Han Serif TC', 'Noto Serif CJK TC', 'Songti TC', 'PMingLiU', 'Charter', 'Georgia', 'serif'], '500', 'none', '29.45px', '0.38px']);
  assert.equal(await background(toolbar), 'rgb(239, 238, 229)');
  await reader.getByRole('button', { name: 'Reading settings' }).click();
  assert.equal(await reader.getByLabel('Theme').inputValue(), 'Kami');
  for (const theme of ['Dark', 'Light', 'Sepia', 'Kami', 'Kami Dark']) {
    await reader.getByLabel('Theme').selectOption(theme);
    const root = page.locator('html');
    assert.equal(await background(root), await background(reader), theme);
    assert.equal(await background(page.locator('body')), await background(reader), theme);
    assert.equal(await root.evaluate((el) => getComputedStyle(el).colorScheme), theme.endsWith('Dark') ? 'dark' : 'light');
  }
  await page.locator('.workspace.theme-kami-dark').waitFor();
  assert.equal(await background(reader), 'rgb(43, 39, 35)');
  await page.reload();
  await nav.getByRole('button', { name: 'Feed', exact: true }).click();
  await list.getByRole('button', { name: /Newsletter example/ }).click();
  assert.equal(await background(nav), 'rgb(25, 23, 21)');
  assert.equal(await background(list), 'rgb(34, 31, 28)');
  await reader.getByRole('button', { name: 'Reading settings' }).click();
  assert.equal(await reader.getByLabel('Theme').inputValue(), 'Kami Dark');
  await reader.getByLabel('Theme').selectOption('Dark');
  assert.equal(await background(nav), 'rgb(53, 65, 55)');
  assert.equal(await background(list), 'rgb(41, 51, 44)');
  assert.equal(await background(toolbar), 'rgb(41, 51, 44)');
  await reader.getByRole('button', { name: 'Mark unread', exact: true }).click();
  const notice = page.getByText('Marked as unread.', { exact: true });
  await notice.waitFor();
  assert.equal(await background(notice.locator('..')), 'rgb(32, 39, 34)');
  await page.getByRole('button', { name: 'Dismiss message' }).click();

  await nav.getByRole('button', { name: 'Inbox' }).click();
  await list.getByRole('button', { name: /EPUB Test Book/ }).click();
  await chapterRoot.locator('head style').waitFor({ state: 'attached' });
  assert.equal(await background(chapterRoot), 'rgb(32, 39, 34)');
  await reader.getByRole('button', { name: 'Reading settings' }).click();
  await reader.getByLabel('Theme').selectOption('Kami');
  await page.frames().find((frame) => frame.url() === 'about:srcdoc').waitForFunction(() => getComputedStyle(document.documentElement).backgroundColor === 'rgb(245, 244, 237)');
  assert.equal(await chapterRoot.evaluate((el) => getComputedStyle(el).fontWeight), '500');
  await list.getByRole('button', { name: /PDF Test Book/ }).click();
  await reader.locator('canvas[aria-label="PDF page 1"]:visible').waitFor();
  assert.equal(await background(reader.locator('.pdf-scroll')), 'rgb(232, 230, 220)');

  await page.setViewportSize({ width: 390, height: 844 });
  await reader.getByRole('button', { name: 'Back to list' }).click();
  await list.getByRole('button', { name: 'Open navigation' }).click();
  await nav.getByRole('button', { name: 'Settings', exact: true }).click();
  await dialog.getByLabel('Theme').selectOption('Sepia');
  assert.equal(await background(dialog), 'rgb(245, 232, 211)');
  await page.reload();
  await list.getByRole('heading', { name: 'Inbox' }).waitFor();
  assert.equal(await background(list), 'rgb(239, 225, 203)');
  await list.getByRole('button', { name: 'Open navigation' }).click();
  assert.equal(await background(nav), 'rgb(236, 220, 195)');
  await nav.getByRole('button', { name: 'Settings', exact: true }).click();
  assert.equal(await dialog.getByLabel('Theme').inputValue(), 'Sepia');
  await dialog.getByLabel('Theme').selectOption('Light');
  assert.equal(await background(dialog), 'rgb(248, 247, 242)');
  await dialog.getByRole('button', { name: 'Close dialog' }).click();
  await nav.getByRole('button', { name: 'Back to list' }).click();
  await list.getByRole('button', { name: /EPUB Test Book/ }).click();
  await chapterRoot.locator('head style').waitFor({ state: 'attached' });
  assert.equal(await background(chapterRoot), 'rgb(248, 247, 242)');
  assert.deepEqual(fonts, []);
});
