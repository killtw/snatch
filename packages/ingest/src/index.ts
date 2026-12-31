import { extractArticle, isHtml } from './article.js';
import { loadRustExtractor, RustExtractionError } from './article-rust.js';
import { render } from './browser.js';
import { BlockedDestination, documentLimit, httpUrl, timeoutMs, transport } from './transport.js';
import type { ReadHop } from './transport.js';

export interface IngestionResult {
  status: 'ready' | 'blocked';
  title: string;
  html: string;
  markdown: string;
}

const rustPath = process.env.SNATCH_RUST_EXTRACTOR;
const extract = rustPath === undefined ? extractArticle : loadRustExtractor(rustPath);

const concurrentJobs = 2;
const queueLimit = 32;
let activeJobs = 0;
const queue: Array<() => void> = [];

export async function ingest(value: string, browserOnly: boolean): Promise<IngestionResult> {
  const blocked: IngestionResult = { status: 'blocked', title: '', html: '', markdown: '' };
  let url: URL;
  try {
    url = httpUrl(value);
    blocked.title = url.hostname.slice(0, 512);
  } catch {
    return blocked;
  }
  if (activeJobs < concurrentJobs) activeJobs++;
  else {
    if (queue.length >= queueLimit) return blocked;
    await new Promise<void>((resume) => queue.push(resume));
  }

  const endpoint = process.env.BROWSER_URL || 'ws://browser:3001/';
  try {
    if (!browserOnly) {
      try {
        const response = await transport(AbortSignal.timeout(timeoutMs), endpoint)(url, { limit: documentLimit });
        if (response.status >= 200 && response.status < 300 && isHtml(response.headers['content-type'])) {
          const { title, content } = extract(response.body, response.url, response.headers['content-type']);
          if (title) blocked.title = title;
          if (content) return { status: 'ready', title: blocked.title, ...content };
        }
      } catch (error) {
        if (error instanceof RustExtractionError) throw error;
        if (error instanceof BlockedDestination) return blocked;
      }
    }

    const signal = AbortSignal.timeout(timeoutMs);
    const page = await render(url, endpoint, signal, transport(signal, endpoint));
    if (page) {
      const { title, content } = extract(page.html, page.url);
      if (title) blocked.title = title;
      if (content) return { status: 'ready', title: blocked.title, ...content };
    }
    return blocked;
  } catch (error) {
    if (error instanceof RustExtractionError) {
      console.error(error.message);
      throw error;
    }
    return blocked;
  } finally {
    const resume = queue.shift();
    if (resume) resume();
    else activeJobs--;
  }
}

export { sanitizeContent } from './article.js';

export function fetchResource(value: string, options: { limit: number; headers?: Record<string, string>; headersUrl?: URL; readHop?: ReadHop }) {
  const url = httpUrl(value);
  const endpoint = process.env.BROWSER_URL || 'ws://browser:3001/';
  return transport(AbortSignal.timeout(timeoutMs), endpoint, options.limit)(url, {
    ...options, headersUrl: options.headersUrl ?? url,
  });
}
export { validateDestination, postResource, transportBackend } from './transport.js';
export type { ReadHop } from './transport.js';
