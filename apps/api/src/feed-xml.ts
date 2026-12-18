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

function alternateLink(element: Element, isAtom: boolean): URL | undefined {
  for (const link of elements(element, 'link')) {
    if (isAtom && link.attrs.rel && link.attrs.rel !== 'alternate') continue;
    const url = httpUrl(isAtom ? link.attrs.href ?? '' : textOf(link), link.base);
    if (url) return url;
  }
}

function publicationDate(element: Element, isAtom: boolean): string | null {
  const dates = isAtom
    ? [...elements(element, 'published'), ...elements(element, 'updated')]
    : [...elements(element, 'pubDate'), ...elements(element, 'date', dublinCore)];
  for (const date of dates) {
    const value = textOf(date).trim();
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

export function parseFeed(body: Buffer, base: URL): ParsedFeed {
  if (body.length > feedXmlLimit) throw new Error('Feed exceeds size limit');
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

  const entries: FeedEntry[] = [];
  const seen = new Set<string>();
  for (const node of nodes.slice(0, maxEntries)) {
    const identifier = elements(node, isAtom ? 'id' : 'guid')[0];
    const guid = textOf(identifier).trim();
    const url = alternateLink(node, isAtom)
      ?? (!isAtom && identifier?.attrs.isPermaLink?.toLowerCase() !== 'false' ? httpUrl(guid) : undefined);
    const title = textOf(elements(node, 'title')[0]).trim().slice(0, 512);
    const bodyNodes = isAtom
      ? [...elements(node, 'content'), ...elements(node, 'summary')]
      : [...elements(node, 'encoded', rssContent), ...elements(node, 'description')];
    let content = '';
    let contentBase = url ?? node.base ?? base;
    for (const element of bodyNodes) {
      if (isAtom && (element.attrs.src || (element.attrs.type && !['text', 'html', 'xhtml'].includes(element.attrs.type)))) continue;
      const candidate = bodyOf(element, isAtom).trim();
      if (!candidate) continue;
      content = candidate.slice(0, maxEntryContent);
      contentBase = element.base ?? contentBase;
      break;
    }
    const identity = guid ? 'id:' + guid : url ? 'url:' + url.href : title || content ? 'text:' + JSON.stringify([title, content]) : '';
    if (!identity || seen.has(identity)) continue;
    seen.add(identity);
    entries.push({
      identity, url: (url ?? base).href, title: title || (url ?? base).href, content, base: contentBase,
      publishedAt: publicationDate(node, isAtom),
    });
  }
  const title = elements(feed, 'title')[0];
  return { titleHtml: title ? bodyOf(title, isAtom) : '', siteUrl: alternateLink(feed, isAtom), entries };
}

export function parseOpml(body: Buffer): Subscription[] {
  if (body.length > opmlXmlLimit) throw new Error('OPML exceeds size limit');
  const root = xmlDocument(decodeXml(body));
  const outlineBody = elements(root, 'body')[0];
  if (root.name !== 'opml' || root.ns || !outlineBody) throw new Error('Expected an OPML document');
  const sources = new Map<string, Subscription>();
  let count = 0;
  function readOutlines(parent: Element) {
    for (const outline of elements(parent, 'outline')) {
      if (++count > 500) throw new Error('OPML contains too many outlines');
      const url = httpUrl(outline.attrs.xmlUrl ?? '');
      if (url && !sources.has(url.href)) {
        const title = outline.attrs.title?.trim() || outline.attrs.text?.trim() || url.href;
        sources.set(url.href, { address: url.href, title: title.slice(0, 512) });
      }
      readOutlines(outline);
    }
  }
  readOutlines(outlineBody);
  return [...sources.values()];
}
