import { createRequire } from 'node:module';
import { isAbsolute } from 'node:path';
import { feedXmlLimit, finishFeed, finishOpml, httpUrl, opmlXmlLimit } from '../../src/feed-xml.js';

type NativeBase<T extends { base?: URL }> = Omit<T, 'base'> & { base?: number };
type Fields = Parameters<typeof finishFeed>[0];
type Link = Fields['links'][number];
type Entry = Fields['entries'][number];
interface NativeParser {
  parseFeedXml(body: Buffer): {
    titleHtml: string;
    bases: Array<{ value: string; parent?: number }>;
    links: NativeBase<Link>[];
    entries: Array<NativeBase<Omit<Entry, 'links'>> & { links: NativeBase<Link>[] }>;
  };
  parseOpmlXml(body: Buffer): Parameters<typeof finishOpml>[0];
}

export function loadRustFeedParser(path: string) {
  if (!isAbsolute(path) || !path.endsWith('.node')) {
    throw new Error('SNATCH_TEST_RUST_ADDON must be an absolute path to a .node file');
  }
  const native: NativeParser = createRequire(import.meta.url)(path);
  return {
    parseFeed(body: Buffer, base: URL) {
      if (body.length > feedXmlLimit) throw new Error('Feed exceeds size limit');
      const feed = native.parseFeedXml(body);
      const bases: URL[] = [];
      const resolve = (index?: number) => index === undefined ? base : bases[index]!;
      for (const { parent, value } of feed.bases) {
        const inherited = resolve(parent);
        bases.push(httpUrl(value, inherited) ?? inherited);
      }
      const link = ({ value, base }: NativeBase<Link>) => ({ value, base: resolve(base) });
      return finishFeed({
        titleHtml: feed.titleHtml,
        links: feed.links.map(link),
        entries: feed.entries.map((entry) => ({ ...entry, base: resolve(entry.base), links: entry.links.map(link) })),
      }, base);
    },
    parseOpml(body: Buffer) {
      if (body.length > opmlXmlLimit) throw new Error('OPML exceeds size limit');
      return finishOpml(native.parseOpmlXml(body));
    },
  };
}
