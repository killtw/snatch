import { fetchResource } from '@snatch/ingest';
import type { ReadHop } from '@snatch/ingest';
import { parse, parseFragment } from 'parse5';
import type { DefaultTreeAdapterTypes } from 'parse5';
import { feedXmlLimit, httpUrl, parseFeed } from './feed-xml.js';
import type { Subscription } from './feed-xml.js';

const feedTypes = new Set(['application/rss+xml', 'application/atom+xml']);
const nonTextTags = new Set(['script', 'style', 'template', 'iframe', 'object', 'noscript']);

type HtmlNode = DefaultTreeAdapterTypes.ChildNode;
type ParsedFeed = ReturnType<typeof parseFeed>;

function textTitle(nodes: HtmlNode[]): string {
  const text: string[] = [];
  const stack = [...nodes].reverse();
  while (stack.length) {
    const node = stack.pop()!;
    if (node.nodeName === '#text' && 'value' in node) text.push(node.value);
    if ('tagName' in node && !nonTextTags.has(node.tagName)) {
      for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]!);
    }
  }
  return Array.from(text.join('').replaceAll('\0', '').trim()).slice(0, 512).join('').trimEnd();
}

function pageMetadata(body: Buffer, base: URL) {
  const document = parse(body.toString('utf8'));
  const html = document.childNodes.find((node) => 'tagName' in node && node.tagName === 'html');
  const head = html && 'childNodes' in html && html.childNodes.find((node) => 'tagName' in node && node.tagName === 'head');
  let title = '';
  let alternate: URL | undefined;
  if (head && 'childNodes' in head) {
    for (const node of head.childNodes) {
      if (!('tagName' in node)) continue;
      if (node.tagName === 'title' && !title) title = textTitle(node.childNodes);
      if (node.tagName !== 'link' || alternate) continue;
      const attr = (name: string) => node.attrs.find((attribute) => attribute.name === name)?.value ?? '';
      if (attr('rel').toLowerCase().split(/\s+/).includes('alternate') &&
          feedTypes.has(attr('type').split(';')[0]!.trim().toLowerCase())) {
        alternate = httpUrl(attr('href'), base);
      }
    }
  }
  return { title, alternate };
}

export class FeedSubscriptionError extends Error {
  constructor() {
    super('Unable to find an RSS or Atom feed at this URL');
  }
}

async function download(url: URL, readHop?: ReadHop) {
  const response = await fetchResource(url.href, { limit: feedXmlLimit, readHop });
  if (response.status !== 200) throw new FeedSubscriptionError();
  return response;
}

export async function feedTitle(feed: ParsedFeed, feedUrl: URL, pageTitle = '', readHop?: ReadHop): Promise<string> {
  const title = textTitle(parseFragment(feed.titleHtml).childNodes);
  if (title || pageTitle) return title || pageTitle;
  if (feed.siteUrl && feed.siteUrl.href !== feedUrl.href) {
    try {
      const site = await download(feed.siteUrl, readHop);
      const siteTitle = pageMetadata(site.body, site.url).title;
      if (siteTitle) return siteTitle;
    } catch { return feedUrl.hostname; }
  }
  return feedUrl.hostname;
}

export async function discoverFeed(url: URL): Promise<Subscription> {
  try {
    const response = await download(url);
    let feed: ParsedFeed;
    try {
      feed = parseFeed(response.body, response.url);
    } catch {
      const { title, alternate } = pageMetadata(response.body, response.url);
      if (!alternate || alternate.href === response.url.href) throw new FeedSubscriptionError();
      const discovered = await download(alternate);
      feed = parseFeed(discovered.body, discovered.url);
      return { address: alternate.href, title: await feedTitle(feed, discovered.url, title) };
    }
    return { address: url.href, title: await feedTitle(feed, response.url) };
  } catch {
    throw new FeedSubscriptionError();
  }
}
