import { legacyHookDecode } from '@exodus/bytes/encoding.js';
import { createRequire } from 'node:module';
import { isAbsolute } from 'node:path';
import { MIMEType } from 'node:util';
import type { extractArticle } from '../../src/article.js';
import { documentLimit } from '../../src/transport.js';

type Extractor = typeof extractArticle;

export function loadRustExtractor(path: string): Extractor {
  if (!isAbsolute(path) || !path.endsWith('.node')) {
    throw new Error('SNATCH_TEST_RUST_ADDON must be an absolute path to a .node file');
  }
  const require = createRequire(import.meta.url);
  const native = require(path);
  if (typeof native.extract !== 'function') throw new Error('Invalid Snatch Rust extractor module');
  const sniff: (source: Buffer, options: { transportLayerEncodingLabel?: string }) => string = require('html-encoding-sniffer');
  return (source, url, contentType) => {
    if (Buffer.byteLength(source) > documentLimit) return { title: '' };
    const html = typeof source === 'string' ? source : legacyHookDecode(source, sniff(source, {
      transportLayerEncodingLabel: new MIMEType(contentType ?? 'text/html').params.get('charset') ?? undefined,
    }));
    return native.extract(html, url.href);
  };
}
