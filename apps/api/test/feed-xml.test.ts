import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { feedXmlLimit, opmlXmlLimit, parseFeed as parseTypeScriptFeed, parseOpml as parseTypeScriptOpml } from '../src/feed-xml.js';
import { loadRustFeedParser } from './support/feed-xml-rust.js';

const base = new URL('https://example.invalid/feeds/source.xml');
const rss = (items: string) => '<rss><channel>' + items + '</channel></rss>';
const opml = (outlines: string) => '<opml><body>' + outlines + '</body></opml>';
const addon = process.env.SNATCH_TEST_RUST_ADDON;
const typescript = { parseFeed: parseTypeScriptFeed, parseOpml: parseTypeScriptOpml };

void describe('TypeScript XML parser', () => verifyParser(typescript));
void describe('Rust Node-API XML parser', { skip: addon === undefined }, () => {
  verifyParser(loadRustFeedParser(addon!));
});

function verifyParser({ parseFeed, parseOpml }: typeof typescript) {
  const readFeed = (text: string) => parseFeed(Buffer.from(text), base);

  void test('Atom selects namespaced entries, base URLs, content and dates in priority order', () => {
    const feed = readFeed('<a:feed xmlns:a=" http://www.w3.org/2005/Atom " xml:base="../news/">' +
      '<a:title>&lt;b&gt;News&lt;/b&gt;</a:title><a:link rel="self" href="feed.xml"/><a:link href="./#top"/>' +
      '<entry><title>Wrong namespace</title></entry>' +
      '<a:entry xml:base="posts/"><a:id> stable </a:id><a:title> A &amp; B </a:title>' +
      '<a:link href="https://user@example.invalid/"/><a:link href="one#top"/>' +
      '<a:content src="external"/><a:content type="image/png">ignored</a:content>' +
      '<a:content type="xhtml" xml:base="../assets/"><div xmlns="http://www.w3.org/1999/xhtml">' +
      '<a data-b="2" href="one?a=1&amp;b=2">A &amp; B</a></div></a:content>' +
      '<a:published>2025-02-30T09:00:00Z</a:published><a:updated>2025-03-01T09:15:00+08:00</a:updated></a:entry>' +
      '<a:entry><a:id>stable</a:id><a:title>Duplicate</a:title></a:entry></a:feed>');
    assert.deepEqual(feed, {
      titleHtml: '&lt;b&gt;News&lt;/b&gt;',
      siteUrl: new URL('https://example.invalid/news/'),
      entries: [{
        identity: 'id:stable', url: 'https://example.invalid/news/posts/one', title: 'A & B',
        content: '<div xmlns="http://www.w3.org/1999/xhtml"><a data-b="2" href="one?a=1&amp;b=2">A &amp; B</a></div>',
        base: new URL('https://example.invalid/news/assets/'), publishedAt: '2025-03-01T01:15:00.000Z',
      }],
    });
  });

  void test('RSS 1.0 retains order and identity across GUID, URL and text fallback', () => {
    const feed = readFeed('<r:RDF xmlns:r="http://www.w3.org/1999/02/22-rdf-syntax-ns#" ' +
      'xmlns="http://purl.org/rss/1.0/" xmlns:d="http://purl.org/dc/elements/1.1/" ' +
      'xmlns:c="http://purl.org/rss/1.0/modules/content/" xml:base="https://example.invalid/other/feed">' +
      '<channel><title>Example</title><link>./</link><item><title>Ignored</title></item></channel>' +
      '<item><guid isPermaLink="FaLsE">https://example.invalid/guid</guid><title>GUID</title>' +
      '<pubDate>0000-01-01</pubDate><d:date>Wed, 21 Oct 2015 07:28:00 GMT</d:date></item>' +
      '<item><link xml:base="javascript:bad">/article#one</link></item><item><link>/article#two</link></item>' +
      '<item><title>Text</title><description>Fallback</description><c:encoded><![CDATA[ <p>body</p> ]]></c:encoded></item>' +
      '<item><guid>https://example.invalid/guid-two#part</guid></item></r:RDF>');
    assert.deepEqual(feed.entries.map(({ identity, url, content, base, publishedAt }) => [identity, url, content, base.href, publishedAt]), [
      ['id:https://example.invalid/guid', '', '', 'https://example.invalid/other/feed', '2015-10-21T07:28:00.000Z'],
      ['url:https://example.invalid/article', 'https://example.invalid/article', '', 'https://example.invalid/article', null],
      ['text:["Text","<p>body</p>"]', '', '<p>body</p>', 'https://example.invalid/other/feed', null],
      ['id:https://example.invalid/guid-two#part', 'https://example.invalid/guid-two', '', 'https://example.invalid/guid-two', null],
    ]);
    assert.equal(feed.siteUrl?.href, 'https://example.invalid/other/');
  });

  void test('OPML preserves order, literal and referenced whitespace, and first canonical URL', () => {
    const xml = '<?xml\tversion="1.0" encoding="UTF-16"?>' + opml(
      '<outline text="Folder"><outline xmlUrl="HTTPS://EXAMPLE.INVALID:443/a#t" title=" A\r\nB&#xA;C &amp; D "/>' +
      '<outline xmlUrl="https://example.invalid/a" title="Duplicate"/>' +
      '<outline xml:base="https://example.invalid/" xmlUrl="relative"/>' +
      '<outline xmlUrl="http://reader@example.invalid/"/>' +
      '<outline xmlns="urn:ignore"><outline xmlUrl="https://example.invalid/ignored"/></outline>' +
      '<outline xmlUrl="https://example.invalid/b" text="Fallback"/></outline>');
    const le = Buffer.from('\ufeff' + xml, 'utf16le');
    const be = Buffer.from(le).swap16();
    for (const bytes of [le, be]) {
      assert.deepEqual(parseOpml(bytes), [
        { address: 'https://example.invalid/a', title: 'A B\nC & D' },
        { address: 'https://example.invalid/b', title: 'Fallback' },
      ]);
    }
  });

  void test('applies entry, outline, byte and XML structure limits', () => {
    const title = 'a'.repeat(511) + '\u{1f31f}';
    const content = 'x'.repeat(256 * 1024 - 1) + '\u{1f31f}';
    const feed = readFeed(rss('<item><title>' + title + '</title><description>' + content + '</description></item>' +
      '<item><guid>duplicate</guid></item>'.repeat(249) + '<item><guid>past limit</guid></item>'));
    assert.deepEqual(feed.entries.map(({ identity }) => identity), [
      'text:' + JSON.stringify([title.slice(0, 512), content.slice(0, 256 * 1024)]), 'id:duplicate',
    ]);
    assert.equal(readFeed(rss('<x>'.repeat(46) + '</x>'.repeat(46))).entries.length, 0);
    assert.throws(() => readFeed(rss('<x>'.repeat(47) + '</x>'.repeat(47))));
    assert.equal(readFeed(rss('<x/>'.repeat(39_998))).entries.length, 0);
    assert.throws(() => readFeed(rss('<x/>'.repeat(39_997) + 'x<![CDATA[]]>')));
    assert.throws(() => parseFeed(Buffer.alloc(feedXmlLimit + 1), base), /size limit/);
    assert.throws(() => parseOpml(Buffer.alloc(opmlXmlLimit + 1)), /size limit/);
    assert.deepEqual(parseOpml(Buffer.from(opml('<outline/>'.repeat(500)))), []);
    assert.throws(() => parseOpml(Buffer.from(opml('<outline/>'.repeat(501)))), /too many outlines/);
  });

  void test('rejects invalid encoding, markup, namespaces and entities', () => {
    for (const xml of [
      '<!DOCTYPE rss [<!ENTITY greeting "hello">]>' + rss(''),
      rss('<item>&unknown;</item>'), rss('<item>&#xD800;</item>'), rss('<item>&#0;</item>'),
      rss('<item>]]></item>'), rss('<item a="<"/>'), rss('<item a="1"a="2"/>'),
      rss('<item xmlns:a="urn:x" xmlns:b="urn:x" a:key="1" b:key="2"/>'),
      rss('<a:item/>'), rss('<:item/>'), rss('<item></channel>'), rss('') + '<rss/>',
      '<?xml version="1."?>' + rss(''), '<?xml version="1.0" encoding="1"?>' + rss(''),
      rss('<?test!data?>'), rss('') + 'trailing', '<rss><channel',
    ]) {
      assert.throws(() => readFeed(xml), Error, xml.slice(0, 120));
    }
    for (const body of [Buffer.from([0xc0, 0x80]), Buffer.from([0xfe, 0xff, 0xd8, 0]), Buffer.from([0xff, 0xfe, 0x3c])]) {
      assert.throws(() => parseFeed(body, base));
      assert.throws(() => parseOpml(body));
    }
    const xml11 = '<?xml version="1.1"?>' + rss('<title>first\r\u0085second\u2028third</title><item><guid>&#1;</guid></item>');
    assert.equal(readFeed(xml11).titleHtml, 'first\nsecond\nthird');
    assert.equal(readFeed(xml11).entries[0]?.identity, 'id:\x01');
  });
}
