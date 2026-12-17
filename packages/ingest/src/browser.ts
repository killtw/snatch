import { chromium } from 'playwright-core';
import type { BrowserContext, Route } from 'playwright-core';
import { isHtml } from './article.js';
import { abortable, documentLimit, httpUrl, timeoutMs, userAgent } from './transport.js';
import type { Transport } from './transport.js';

const routedRequestsLimit = 64;
const concurrentRequestsLimit = 6;
const assetLimit = 2 * 1024 * 1024;
const assetTypes = new Set(['script', 'stylesheet', 'fetch', 'xhr']);
const forwardedHeaders = [
  'access-control-allow-origin', 'access-control-expose-headers', 'content-type',
  'content-security-policy', 'cross-origin-embedder-policy', 'cross-origin-resource-policy',
  'x-content-type-options',
];

function fulfill(route: Route, response: Awaited<ReturnType<Transport>>) {
  const headers: Record<string, string> = {};
  for (const name of forwardedHeaders) {
    const value = response.headers[name];
    if (typeof value === 'string') headers[name] = value;
  }
  if (route.request().resourceType() === 'document') {
    headers['content-type'] ??= 'text/html';
    const policy = "frame-src 'none'; object-src 'none'; worker-src 'none'; form-action 'none'";
    headers['content-security-policy'] = headers['content-security-policy']
      ? headers['content-security-policy'] + ', ' + policy
      : policy;
  }
  return route.fulfill({ status: response.status, headers, body: response.body });
}

export async function render(url: URL, endpoint: string, signal: AbortSignal, fetch: Transport) {
  // Chromium can bypass interception after a synthetic 3xx. Start it at the checked final URL.
  const document = await fetch(url, { limit: documentLimit });
  if (document.status < 200 || (document.status >= 300 && document.status < 400) ||
      !isHtml(document.headers['content-type'])) return;

  const connection = chromium.connect(endpoint, { timeout: timeoutMs });
  const browser = await abortable(signal, connection).catch((error: unknown) => {
    void connection.then((late) => late.close()).catch(() => undefined);
    throw error;
  });
  let context: BrowserContext | undefined;
  try {
    context = await abortable(signal, browser.newContext({
      serviceWorkers: 'block',
      acceptDownloads: false,
      userAgent,
      permissions: [],
    }));
    await abortable(signal, context.routeWebSocket('**/*', (socket) => socket.close()));
    let requestCount = 0;
    let activeRequests = 0;
    let initialNavigation = true;
    await abortable(signal, context.route('**/*', async (route) => {
      try {
        signal.throwIfAborted();
        const request = route.request();
        const target = httpUrl(request.url());
        if (request.isNavigationRequest()) {
          if (!initialNavigation || target.href !== document.url.href || request.method() !== 'GET') {
            await route.abort();
            return;
          }
          initialNavigation = false;
          await fulfill(route, document);
          return;
        }

        const method = request.method();
        if (!assetTypes.has(request.resourceType()) || (method !== 'GET' && method !== 'HEAD') ||
            ++requestCount > routedRequestsLimit || activeRequests >= concurrentRequestsLimit) {
          await route.abort();
          return;
        }
        const headers = request.headers();
        activeRequests++;
        try {
          const resource = await fetch(target, {
            method,
            limit: assetLimit,
            sameOrigin: true,
            headers: {
              ...(headers.accept ? { accept: headers.accept } : {}),
              ...(headers.origin ? { origin: headers.origin } : {}),
            },
          });
          if (resource.status < 200 || (resource.status >= 300 && resource.status < 400)) {
            await route.abort();
            return;
          }
          await fulfill(route, resource);
        } finally {
          activeRequests--;
        }
      } catch {
        await route.abort().catch(() => undefined);
      }
    }));
    const page = await abortable(signal, context.newPage());
    await abortable(signal, page.goto(document.url.href, { waitUntil: 'domcontentloaded' }));
    if (page.url() !== document.url.href) return;
    await abortable(signal, page.waitForFunction(() => (window.document.body?.innerText.trim().length ?? 0) >= 200,
      undefined, { timeout: 3_000 })).catch(() => undefined);
    signal.throwIfAborted();
    const snapshot = await abortable(signal, page.evaluate((limit) => {
      const root = window.document.documentElement;
      if (!root || root.textContent.length > limit) return null;
      const html = root.outerHTML;
      return html.length <= limit ? html : null;
    }, documentLimit));
    if (snapshot && Buffer.byteLength(snapshot) <= documentLimit) return { html: snapshot, url: document.url };
  } finally {
    // Closing the Playwright connection also disposes its contexts if the deadline has passed.
    if (!signal.aborted) await abortable(signal, context?.close() ?? Promise.resolve()).catch(() => undefined);
    void browser.close().catch(() => undefined);
  }
}
