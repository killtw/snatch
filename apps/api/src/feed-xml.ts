import { createRequire } from 'node:module';
import { isAbsolute } from 'node:path';
import { SaxesParser } from 'saxes';

export const feedXmlLimit = 2 * 1024 * 1024;
export const opmlXmlLimit = 512 * 1024;
const atom = 'http://www.w3.org/2005/Atom';
const rss1 = 'http://purl.org/rss/1.0/';
const rdf = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const rssContent = 'http://purl.org/rss/1.0/modules/content/';
const dublinCore = 'http://purl.org/dc/elements/1.1/';
const maxNodes = 40_000;
const maxDepth = 48;
const maxEntries = 250;
const maxEntryContent = 256 * 1024;

type Element = {
  name: string;
  ns: string;
  attrs: Record<string, string>;
  base: URL | undefined;
  children: Array<Element | string>;
};

export type Subscription = { address: string; title: string };
export type FeedEntry = { identity: string; url: string; title: string; content: string; base: URL; publishedAt: string | null };
type ParsedFeed = { titleHtml: string; siteUrl: URL | undefined; entries: FeedEntry[] };
type Link<Base> = { value: string; base?: Base };
type FeedFields<Base> = {
  titleHtml: string;
  links: Link<Base>[];
  entries: Array<{
    guid: string; useGuidAsUrl: boolean; links: Link<Base>[];
    title: string; content: string; base?: Base; dates: string[];
  }>;
};
type Outline = { address: string; title: string; text: string };
type NativeParser = {
  parseFeedXml(body: Buffer): FeedFields<number> & { bases: Array<{ value: string; parent?: number }> };
  parseOpmlXml(body: Buffer): Outline[];
};

function loadNativeParser(path: string): NativeParser {
  if (!isAbsolute(path) || !path.endsWith('.node')) {
    throw new Error('SNATCH_RUST_FEED_PARSER must be an absolute path to a .node file');
  }
  const native = createRequire(import.meta.url)(path);
  if (typeof native.parseFeedXml !== 'function' || typeof native.parseOpmlXml !== 'function') {
    throw new Error('Invalid Snatch Rust feed parser module');
  }
  return native;
}

const rustPath = process.env.SNATCH_RUST_FEED_PARSER;
const nativeParser = rustPath === undefined ? undefined : loadNativeParser(rustPath);
export const feedParser = nativeParser ? 'rust' : 'typescript';

export function httpUrl(value: string, base?: URL): URL | undefined {
  if (!value.trim() || value.length > 8192 || value.includes('\0')) return undefined;
  try {
    const url = new URL(value, base);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return undefined;
    url.hash = '';
    return url.href.length <= 8192 ? url : undefined;
  } catch {
    return undefined;
  }
}

export function escapeXml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char]!);
}

function xmlDocument(text: string, base?: URL): Element {
  let root: Element | undefined;
  let nodes = 0;
  const stack: Element[] = [];
  const parser = new SaxesParser({ xmlns: true });
  parser.on('doctype', () => { throw new Error('DOCTYPE is not supported'); });
  parser.on('opentag', (tag) => {
    if (++nodes > maxNodes || stack.length >= maxDepth) throw new Error('XML structure exceeds limits');
    const parent = stack.at(-1);
    const inherited = parent?.base ?? base;
    const attrs: Record<string, string> = Object.create(null);
    for (const [name, attr] of Object.entries(tag.attributes)) attrs[name] = attr.value;
    const element: Element = {
      name: tag.local, ns: tag.uri, attrs,
      base: attrs['xml:base'] ? httpUrl(attrs['xml:base'], inherited) ?? inherited : inherited,
      children: [],
    };
    if (parent) parent.children.push(element);
    else root = element;
    stack.push(element);
  });
  const append = (value: string) => {
    if (++nodes > maxNodes) throw new Error('XML structure exceeds limits');
    stack.at(-1)?.children.push(value);
  };
  parser.on('text', append);
  parser.on('cdata', append);
  parser.on('closetag', () => { stack.pop(); });
  parser.write(text).close();
  if (!root) throw new Error('Empty XML document');
  return root;
}

function elements(element: Element, name: string, ns = element.ns): Element[] {
  return element.children.filter((child): child is Element => typeof child !== 'string' && child.name === name && child.ns === ns);
}

function textOf(element?: Element): string {
  return element?.children.map((child) => typeof child === 'string' ? child : textOf(child)).join('') ?? '';
}

function markup(element: Element): string {
  return element.children.map((child) => {
    if (typeof child === 'string') return escapeXml(child);
    const attrs = Object.entries(child.attrs).map(([name, value]) => ' ' + name + '="' + escapeXml(value) + '"').join('');
    return '<' + child.name + attrs + '>' + markup(child) + '</' + child.name + '>';
  }).join('');
}

function bodyOf(element: Element, atomBody: boolean): string {
  if (atomBody && (!element.attrs.type || element.attrs.type === 'text')) return escapeXml(textOf(element));
  return element.children.some((child) => typeof child !== 'string') ? markup(element) : textOf(element);
}

function decodeXml(body: Buffer): string {
  if (body[0] === 0xfe && body[1] === 0xff) return new TextDecoder('utf-16be', { fatal: true }).decode(body);
  if (body[0] === 0xff && body[1] === 0xfe) return new TextDecoder('utf-16le', { fatal: true }).decode(body);
  return new TextDecoder('utf-8', { fatal: true }).decode(body);
}

function feedLinks(element: Element, isAtom: boolean): Link<URL>[] {
  return elements(element, 'link')
    .filter((link) => !isAtom || !link.attrs.rel || link.attrs.rel === 'alternate')
    .map((link) => ({ value: isAtom ? link.attrs.href ?? '' : textOf(link), base: link.base }));
}

function publicationDate(dates: string[]): string | null {
  for (const date of dates) {
    const value = date.trim();
    const isoDay = /^(\d{4}-\d{2}-\d{2})(?:T|$)/i.exec(value)?.[1];
    if (isoDay) {
      const midnight = new Date(isoDay);
      if (!Number.isFinite(midnight.getTime()) || !midnight.toISOString().startsWith(isoDay)) continue;
    }
    const timestamp = Date.parse(value);
    const parsed = new Date(timestamp);
    if (parsed.getUTCFullYear() >= 1 && parsed.getUTCFullYear() <= 9999) return parsed.toISOString();
  }
  return null;
}

function readFeed(body: Buffer, base: URL): FeedFields<URL> {
  const root = xmlDocument(decodeXml(body), base);
  const isAtom = root.name === 'feed' && (root.ns === atom || root.ns === '');
  let feed: Element;
  let nodes: Element[];
  if (isAtom) {
    feed = root;
    nodes = elements(feed, 'entry');
  } else if (root.name === 'rss' && !root.ns) {
    const channel = elements(root, 'channel')[0];
    if (!channel) throw new Error('RSS channel is missing');
    feed = channel;
    nodes = elements(feed, 'item');
  } else if (root.name === 'RDF' && root.ns === rdf) {
    const channel = elements(root, 'channel', rss1)[0];
    if (!channel) throw new Error('RSS channel is missing');
    feed = channel;
    nodes = elements(root, 'item', rss1);
  } else throw new Error('Expected an RSS or Atom feed');

  const entries = nodes.slice(0, maxEntries).map((node) => {
    const identifier = elements(node, isAtom ? 'id' : 'guid')[0];
    const bodyNodes = isAtom
      ? [...elements(node, 'content'), ...elements(node, 'summary')]
      : [...elements(node, 'encoded', rssContent), ...elements(node, 'description')];
    let content = '';
    let contentBase = node.base;
    for (const element of bodyNodes) {
      if (isAtom && (element.attrs.src || (element.attrs.type && !['text', 'html', 'xhtml'].includes(element.attrs.type)))) continue;
      const candidate = bodyOf(element, isAtom);
      if (!candidate.trim()) continue;
      content = candidate;
      contentBase = element.base;
      break;
    }
    const dates = isAtom
      ? [...elements(node, 'published'), ...elements(node, 'updated')]
      : [...elements(node, 'pubDate'), ...elements(node, 'date', dublinCore)];
    return {
      guid: textOf(identifier), useGuidAsUrl: !isAtom && identifier?.attrs.isPermaLink?.toLowerCase() !== 'false',
      links: feedLinks(node, isAtom), title: textOf(elements(node, 'title')[0]), content, base: contentBase, dates: dates.map(textOf),
    };
  });
  const title = elements(feed, 'title')[0];
  return { titleHtml: title ? bodyOf(title, isAtom) : '', links: feedLinks(feed, isAtom), entries };
}

function finishFeed<Base>(feed: FeedFields<Base>, base: URL, resolve: (value?: Base) => URL | undefined): ParsedFeed {
  function alternateLink(links: Link<Base>[]) {
    for (const link of links) {
      const url = httpUrl(link.value, resolve(link.base));
      if (url) return url;
    }
  }
  const entries: FeedEntry[] = [];
  const seen = new Set<string>();
  for (const entry of feed.entries) {
    const guid = entry.guid.trim();
    const url = alternateLink(entry.links) ?? (entry.useGuidAsUrl ? httpUrl(guid) : undefined);
    const title = entry.title.trim().slice(0, 512);
    const content = entry.content.trim().slice(0, maxEntryContent);
    const inherited = resolve(entry.base);
    const contentBase = (content ? inherited ?? url : url ?? inherited) ?? base;
    const identity = guid ? 'id:' + guid : url ? 'url:' + url.href : title || content ? 'text:' + JSON.stringify([title, content]) : '';
    if (!identity || seen.has(identity)) continue;
    seen.add(identity);
    entries.push({
      identity, url: url?.href ?? '', title: title || (url ?? base).href, content, base: contentBase,
      publishedAt: publicationDate(entry.dates),
    });
  }
  return { titleHtml: feed.titleHtml, siteUrl: alternateLink(feed.links), entries };
}

export function parseFeed(body: Buffer, base: URL): ParsedFeed {
  if (body.length > feedXmlLimit) throw new Error('Feed exceeds size limit');
  if (!nativeParser) return finishFeed(readFeed(body, base), base, (value) => value);
  const feed = nativeParser.parseFeedXml(body);
  const bases: URL[] = [];
  for (const { parent, value } of feed.bases) {
    const inherited = parent === undefined ? base : bases[parent]!;
    bases.push(httpUrl(value, inherited) ?? inherited);
  }
  return finishFeed(feed, base, (index) => index === undefined ? base : bases[index]);
}

function readOutlines(body: Buffer): Outline[] {
  const root = xmlDocument(decodeXml(body));
  const outlineBody = elements(root, 'body')[0];
  if (root.name !== 'opml' || root.ns || !outlineBody) throw new Error('Expected an OPML document');
  const outlines: Outline[] = [];
  function walk(parent: Element) {
    for (const outline of elements(parent, 'outline')) {
      if (outlines.length >= 500) throw new Error('OPML contains too many outlines');
      outlines.push({ address: outline.attrs.xmlUrl ?? '', title: outline.attrs.title ?? '', text: outline.attrs.text ?? '' });
      walk(outline);
    }
  }
  walk(outlineBody);
  return outlines;
}

export function parseOpml(body: Buffer): Subscription[] {
  if (body.length > opmlXmlLimit) throw new Error('OPML exceeds size limit');
  const outlines = nativeParser ? nativeParser.parseOpmlXml(body) : readOutlines(body);
  const sources = new Map<string, Subscription>();
  for (const outline of outlines) {
    const url = httpUrl(outline.address);
    if (url && !sources.has(url.href)) {
      const title = outline.title.trim() || outline.text.trim() || url.href;
      sources.set(url.href, { address: url.href, title: title.slice(0, 512) });
    }
  }
  return [...sources.values()];
}
