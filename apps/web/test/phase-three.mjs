import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';

const baseItem = { kind: 'web', url: '', location: 'inbox', isRead: false, progress: 0, status: 'ready', sourceId: null, html: '', markdown: 'Article text.' };
const timestamp = '2026-12-17T14:00:00.000Z';

async function fixture(t, viewport, configured = false, configFailures = []) {
  const server = await createServer({
    configFile: false, envDir: false, cacheDir: 'node_modules/.vite-phase-three',
    server: { host: '127.0.0.1', port: 0 },
  });
  await server.listen();
  t.after(() => server.close());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport });
  page.setDefaultTimeout(6000);
  const items = [{ ...baseItem, id: 'one', title: 'First article', tags: ['existing'] }, { ...baseItem, id: 'two', title: 'Second article', tags: [] }];
  let config = { baseUrl: configured ? 'http://localhost:11434/v1' : null, chatModel: configured ? 'local' : null, autoSummarize: false, autoTag: false, keyConfigured: false };
  let token;
  let target;
  let deliveries = [];
  const writes = [];
  const delayedAsk = Promise.withResolvers();
  const askReleased = Promise.withResolvers();
  let lateAsk = false;
  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    const data = request.postDataJSON();
    const json = (value) => route.fulfill({ json: value });
    const empty = () => route.fulfill({ status: 204 });
    if (method !== 'GET') writes.push({ method, path, data });
    if (path === '/api/auth/me') return json({ user: { email: 'reader@example.invalid' } });
    if (path === '/api/feeds' || path === '/api/tags') return json([]);
    if (path === '/api/items') return json(items);
    const item = items.find(({ id }) => path === '/api/items/' + id);
    if (item) { if (method === 'PATCH') Object.assign(item, data); return json(item); }
    if (path === '/api/ai/config') {
      if (method === 'GET' && configFailures.length) {
        const status = configFailures.shift();
        return status ? route.fulfill({ status, json: {} }) : route.abort();
      }
      if (method === 'PUT') {
        const { apiKey, ...fields } = data;
        config = { ...fields, keyConfigured: !!apiKey || (!!fields.baseUrl && config.keyConfigured) };
      }
      return json(config);
    }
    if (path === '/api/ai/items/one') return json({ summary: 'Saved summary for the first article.', tags: [] });
    if (path === '/api/ai/items/two') return json({ summary: 'Saved summary for the second article.', tags: [] });
    if (path === '/api/ai/items/one/summary') {
      assert.equal(method, 'POST');
      assert.deepEqual(data, { force: true });
      return json({ summary: 'Fresh summary.' });
    }
    if (path === '/api/ai/items/one/tags') return json({ tags: ['existing', 'new-tag'] });
    if (path === '/api/ai/items/one/ask') {
      if (!lateAsk) { lateAsk = true; return json({ answer: 'An answer for the first article.' }); }
      await delayedAsk.promise;
      try { await json({ answer: 'Late answer from the first article.' }); } finally { askReleased.resolve(); }
      return;
    }
    if (path === '/api/tokens') {
      if (method === 'GET') return json(token ? [token] : []);
      token = { ...data, id: 'token-1', createdAt: timestamp };
      return json({ ...token, token: 'fixture-only-pat' });
    }
    if (path === '/api/tokens/token-1' && method === 'DELETE') { token = undefined; return empty(); }
    if (path === '/api/outbound/targets') {
      if (method === 'GET') return json(target ? [target] : []);
      target = { ...data, id: 'hook-1' };
      deliveries = [{ id: 'delivery-1', event: 'item.updated', status: 'delivered', attempts: 2, targetId: target.id, createdAt: timestamp }];
      return json({ ...target, secret: 'fixture-only-signing-value' });
    }
    if (path === '/api/outbound/targets/hook-1') {
      if (method === 'DELETE') { target = undefined; deliveries = []; return empty(); }
      target = { ...target, ...data };
      return json(target);
    }
    if (path === '/api/outbound/targets/hook-1/rotate') return json({ secret: 'fixture-only-rotated-value' });
    if (path === '/api/outbound/deliveries') return json(deliveries);
    return route.fulfill({ status: 404 });
  });
  await page.goto(server.resolvedUrls.local[0]);
  return { page, writes, delayedAsk, askReleased };
}

const button = (scope, name) => scope.getByRole('button', { name, exact: true });

async function assertNoStoredCredentials(page) {
  const stored = await page.evaluate(() => JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]));
  assert.doesNotMatch(stored, /fixture-only-/);
}

test('BYOK sends write-only API key, keeps it on blank updates, and shows saved preferences', async (t) => {
  const { page, writes } = await fixture(t);
  await button(page, 'Settings').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Provider base URL').fill('https://provider.example.invalid/v1');
  await dialog.getByLabel('Chat model').fill('chat-model');
  const key = dialog.getByLabel('API key', { exact: true });
  const fixtureKey = 'fixture-only-api-key';
  await key.fill(fixtureKey);
  await dialog.getByLabel('Automatically summarize new Inbox items').check();
  await button(dialog, 'Save AI settings').click();
  await dialog.getByText('AI settings saved.').waitFor();
  assert.equal(await key.inputValue(), '');
  assert.deepEqual(writes.at(-1), { path: '/api/ai/config', method: 'PUT', data: { baseUrl: 'https://provider.example.invalid/v1', chatModel: 'chat-model', apiKey: fixtureKey, autoSummarize: true, autoTag: false } });

  await button(dialog, 'Close dialog').click();
  await button(page, 'Settings').click();
  await dialog.getByText('API key configured. Leave this field blank to keep it.').waitFor();
  assert.equal(await key.inputValue(), '');
  assert.equal(await dialog.getByLabel('Chat model').inputValue(), 'chat-model');
  await dialog.getByLabel('Automatically tag new Inbox items').check();
  await button(dialog, 'Save AI settings').click();
  await dialog.getByText('AI settings saved.').waitFor();
  assert.equal(writes.at(-1).data.autoTag, true);
  assert.ok(!Object.hasOwn(writes.at(-1).data, 'apiKey'));
  await assertNoStoredCredentials(page);
});

test('mobile MCP settings issue a scoped token once and can revoke it', async (t) => {
  const { page, writes } = await fixture(t, { width: 390, height: 844 });
  await button(page, 'Open navigation').click();
  await button(page, 'Settings').click();
  const dialog = page.getByRole('dialog');
  await button(dialog, 'MCP').click();
  await dialog.getByText(new URL('/mcp', page.url()).href, { exact: true }).waitFor();
  await dialog.getByText('Bearer YOUR_TOKEN', { exact: true }).waitFor();
  assert.equal(await dialog.getByLabel('Token scope').inputValue(), 'read_only');
  await dialog.getByLabel('Token name').fill('Reading agent');
  await dialog.getByLabel('Token scope').selectOption('read_write');
  await button(dialog, 'Create token').click();
  const tokenField = dialog.getByLabel('Personal access token', { exact: true });
  await tokenField.waitFor();
  assert.equal(await tokenField.inputValue(), 'fixture-only-pat');
  assert.deepEqual(writes.at(-1), { method: 'POST', path: '/api/tokens', data: { name: 'Reading agent', scope: 'read_write' } });
  await assertNoStoredCredentials(page);

  await button(dialog, 'AI provider').click();
  await button(dialog, 'MCP').click();
  await dialog.getByText('Reading agent').waitFor();
  assert.equal(await tokenField.count(), 0);
  await button(dialog, 'Revoke Reading agent').click();
  await button(dialog, 'Revoke token').click();
  await dialog.getByText('No personal access tokens.').waitFor();
  assert.equal(writes.at(-1).path, '/api/tokens/token-1');
  assert.equal(writes.at(-1).method, 'DELETE');
});

test('webhook targets support subscriptions, filters, secret rotation, deliveries and deletion', async (t) => {
  const { page, writes } = await fixture(t);
  await button(page, 'Settings').click();
  const dialog = page.getByRole('dialog');
  await button(dialog, 'Webhooks').click();
  await button(dialog, 'Add target').click();
  const targetUrl = 'https://hooks.example.invalid/snatch';
  await dialog.getByLabel('Target URL').fill(targetUrl);
  await dialog.getByLabel('item.created').uncheck();
  await dialog.getByLabel('item.archived').uncheck();
  await dialog.getByLabel('Location filter').selectOption('inbox');
  await dialog.getByLabel('Source type filter').selectOption('web');
  await dialog.getByLabel('Tag filter').fill('news');
  await button(dialog, 'Create target').click();
  const signingField = dialog.getByLabel('Signing secret', { exact: true });
  await signingField.waitFor();
  assert.equal(await signingField.inputValue(), 'fixture-only-signing-value');
  assert.deepEqual(writes.at(-1).data, { url: targetUrl, enabled: true, events: ['item.updated'], location: 'inbox', sourceType: 'web', tag: 'news' });

  await button(dialog, 'Close dialog').click();
  await button(page, 'Settings').click();
  await button(dialog, 'Webhooks').click();
  await dialog.getByText('Filters: inbox, web, news').waitFor();
  assert.equal(await signingField.count(), 0);
  await button(dialog, 'Edit target').click();
  await dialog.getByLabel('Enabled', { exact: true }).uncheck();
  await dialog.getByLabel('Source type filter').selectOption('');
  await button(dialog, 'Save target').click();
  await dialog.getByText('Disabled · item.updated').waitFor();
  assert.equal(writes.at(-1).method, 'PATCH');
  assert.equal(writes.at(-1).data.sourceType, null);
  assert.equal(writes.at(-1).data.enabled, false);

  await button(dialog, 'Rotate secret').click();
  await button(dialog, 'Rotate signing secret').click();
  await signingField.waitFor();
  assert.equal(await signingField.inputValue(), 'fixture-only-rotated-value');
  await assertNoStoredCredentials(page);
  await button(dialog, 'Hide signing secret').click();
  await signingField.waitFor({ state: 'detached' });
  await button(dialog, 'Refresh deliveries').click();
  await dialog.getByText(/delivered.*2 attempts/).waitFor();
  await button(dialog, 'Delete target').click();
  await dialog.getByText('Queued deliveries will be canceled. Requests already in flight may still arrive.').waitFor();
  await button(dialog, 'Delete target').click();
  await dialog.getByText('No webhook targets.').waitFor();
  await dialog.getByText('No deliveries yet.').waitFor();
  assert.equal(writes.at(-1).method, 'DELETE');
});

test('article AI reads saved results, applies tag suggestions and ignores a late answer after switching articles', async (t) => {
  const { page, writes, delayedAsk, askReleased } = await fixture(t, undefined, true);
  await page.getByRole('button', { name: /First article/ }).click();
  const panel = page.getByRole('region', { name: 'Ask AI' });
  const saved = page.getByText('Saved summary for the first article.');
  await saved.waitFor();
  await button(page, 'Summarize').click();
  await saved.waitFor({ state: 'detached' });
  await button(page, 'Summarize').click();
  await button(page, 'Regenerate').click();
  await page.getByText('Fresh summary.').waitFor();
  await button(page, 'Tags').click();
  const dialog = page.getByRole('dialog');
  await button(dialog, 'Suggest tags').click();
  await dialog.getByText('new-tag', { exact: true }).waitFor();
  assert.equal(await dialog.getByRole('listitem').count(), 1);
  await button(dialog, 'Apply suggested tags').click();
  await button(dialog, 'Save tags').click();
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(writes.at(-1).data, { tags: ['existing', 'new-tag'] });
  await button(page, 'Ask AI').click();
  assert.deepEqual(await panel.getByRole('button').allTextContents(), ['Ask']);
  const question = panel.getByLabel('Ask about this article');
  await question.fill('What happened?');
  await button(panel, 'Ask').click();
  await panel.getByText('An answer for the first article.').waitFor();
  assert.deepEqual(writes.at(-1), { method: 'POST', path: '/api/ai/items/one/ask', data: { question: 'What happened?' } });
  await question.fill('Is this still the first article?');
  const requested = page.waitForRequest((request) => request.url().endsWith('/one/ask'));
  await button(panel, 'Ask').click();
  await requested;
  await page.getByRole('button', { name: /Second article/ }).click();
  await panel.waitFor({ state: 'detached' });
  await button(page, 'Ask AI').click();
  await page.getByText('Saved summary for the second article.').waitFor();
  delayedAsk.resolve();
  await askReleased.promise;
  assert.doesNotMatch(await panel.innerText(), /first article/i);
  assert.equal(await question.inputValue(), '');
  await button(page, 'Ask AI').click();
  await panel.waitFor({ state: 'detached' });
});

test('reader recovers from network and server errors loading AI settings', async (t) => {
  const { page } = await fixture(t, undefined, true, [0, 503]);
  await page.getByRole('button', { name: /First article/ }).click();
  await button(page, 'Ask AI').waitFor();
});

test('opening Settings syncs the provider without saving after a failed initial load', async (t) => {
  const { page, writes } = await fixture(t, undefined, true, [403]);
  await page.getByRole('button', { name: /First article/ }).click();
  await button(page, 'Tags').waitFor();
  assert.equal(await button(page, 'Ask AI').count(), 0);
  await button(page, 'Settings').click();
  await page.getByLabel('Chat model').waitFor();
  await button(page, 'Close dialog').click();
  await button(page, 'Ask AI').waitFor();
  assert.ok(!writes.some(({ path }) => path === '/api/ai/config'));
});

test('tag edits and suggestions are locked while saving', { timeout: 15000 }, async (t) => {
  const { page } = await fixture(t, undefined, true);
  await page.getByRole('button', { name: /First article/ }).click();
  await button(page, 'Tags').click();
  const dialog = page.getByRole('dialog');
  const input = dialog.getByLabel('Tags (comma separated)');
  const suggest = button(dialog, 'Suggest tags');
  const apply = button(dialog, 'Apply suggested tags');
  await suggest.click();
  await apply.waitFor();
  await input.fill('edited');
  const save = Promise.withResolvers();
  const intercepted = Promise.withResolvers();
  await page.route((url) => url.pathname === '/api/items/one', async (route) => {
    const request = route.request();
    if (request.method() === 'PATCH' && request.postDataJSON()?.tags) {
      intercepted.resolve(request);
      await save.promise;
    }
    await route.fallback();
  });
  try {
    await button(dialog, 'Save tags').click();
    const request = await intercepted.promise;
    assert.deepEqual(request.postDataJSON().tags, ['edited']);
    assert.equal(request.existingResponse(), null);
    for (const control of [input, suggest, apply]) assert.ok(await control.isDisabled());
  } finally { save.resolve(); }
  await dialog.waitFor({ state: 'hidden' });
});

for (const theme of ['Kami', 'Kami Dark']) {
  test('reader AI follows keyless settings without reloading in ' + theme, async (t) => {
    const { page, writes } = await fixture(t, { width: 1440, height: 900 });
    const requests = [];
    await page.route('**/api/ai/items/**', (route) => {
      const request = route.request();
      requests.push(request.url());
      if (request.method() === 'GET') return route.fulfill({ json: { summary: null, tags: ['reading', 'notes'], pending: true } });
      if (request.url().endsWith('/summary')) return route.fulfill({ json: { summary: 'A short introduction to keeping reading notes.' } });
      return route.fallback();
    });
    const capture = async (name) => {
      if (process.env.SNATCH_SCREENSHOTS) await page.screenshot({ path: process.env.SNATCH_SCREENSHOTS + '/' + (theme === 'Kami' ? 'light-' : 'dark-') + name + '.png' });
    };
    const dialog = page.getByRole('dialog');
    const click = (name) => button(page, name).click();
    await page.getByRole('button', { name: /First article/ }).click();
    await click('Reading settings');
    await page.getByRole('main').getByLabel('Theme').selectOption(theme);
    await click('Reading settings');
    const hidden = async (expectedRequests = 0) => {
      for (const name of ['Summarize', 'Ask AI', 'Article AI']) assert.equal(await button(page, name).count(), 0);
      assert.equal(await page.getByRole('region', { name: 'Summary' }).count(), 0);
      assert.equal(await page.getByRole('region', { name: 'Ask AI' }).count(), 0);
      await capture('off');
      await click('Tags');
      await dialog.getByLabel('Tags (comma separated)').waitFor();
      assert.equal(await button(dialog, 'Suggest tags').count(), 0);
      await capture('off-tags');
      await page.keyboard.press('Escape');
      assert.equal(requests.length, expectedRequests);
    };
    await hidden();
    await click('Settings');
    await dialog.getByLabel('Provider base URL').fill('http://localhost:11434/v1');
    await dialog.getByLabel('Chat model').fill('local');
    await click('Save AI settings');
    await dialog.getByText('AI settings saved.').waitFor();
    await click('Close dialog');
    await page.getByText('Preparing AI results...').waitFor();
    const summarize = button(page.locator('header'), 'Summarize');
    assert.equal(await summarize.getAttribute('aria-expanded'), 'true');
    await summarize.click();
    await page.getByText('A short introduction to keeping reading notes.').waitFor();
    assert.equal(await button(page, 'Article AI').count(), 0);
    await capture('reader');
    await click('Tags');
    await button(dialog, 'Suggest tags').waitFor();
    await capture('tags');
    await page.keyboard.press('Escape');
    await button(page, 'Ask AI').press('Enter');
    await page.getByLabel('Ask about this article').fill('What happened?');
    await click('Ask');
    await page.getByText('An answer for the first article.').waitFor();
    await capture('ask');
    await page.waitForResponse((r) => r.url().endsWith('/ai/items/one'));
    await click('Settings');
    page.once('dialog', (confirmation) => confirmation.accept());
    await click('Clear AI settings');
    await dialog.getByText('AI settings saved.').waitFor();
    assert.deepEqual(writes.at(-1), { path: '/api/ai/config', method: 'PUT', data: { baseUrl: null, chatModel: null, autoSummarize: false, autoTag: false } });
    await click('Close dialog');
    const afterClear = requests.length;
    await hidden(afterClear);
    await page.waitForTimeout(1200);
    assert.equal(requests.length, afterClear);
    await page.getByRole('button', { name: /Second article/ }).click();
    await page.getByRole('heading', { name: 'Second article' }).waitFor();
    await hidden(afterClear);
  });
}
