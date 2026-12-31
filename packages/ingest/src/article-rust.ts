import { legacyHookDecode } from '@exodus/bytes/encoding.js';
import { createRequire } from 'node:module';
import { isAbsolute } from 'node:path';
import { MIMEType } from 'node:util';
import type { extractArticle } from './article.js';
import { documentLimit } from './transport.js';

type Extractor = typeof extractArticle;

export function loadRustExtractor(path: string): Extractor {
  if (!isAbsolute(path) || !path.endsWith('.node')) {
    throw new Error('SNATCH_RUST_EXTRACTOR must be an absolute path to a .node file');
  }
  const require = createRequire(import.meta.url);
  const native = require(path);
  if (typeof native.extract !== 'function') throw new Error('Invalid Snatch Rust extractor module');
  const sniff: (source: Buffer, options: { transportLayerEncodingLabel?: string }) => string = require('html-encoding-sniffer');
  return (source, url, contentType) => {
    if (Buffer.byteLength(source) > documentLimit) return { title: '' };
    try {
      const html = typeof source === 'string' ? source : legacyHookDecode(source, sniff(source, {
        transportLayerEncodingLabel: new MIMEType(contentType ?? 'text/html').params.get('charset') ?? undefined,
      }));
      return native.extract(html, url.href);
    } catch (cause) {
      throw new RustExtractionError('Rust article extraction failed', { cause });
    }
  };
}

export class RustExtractionError extends Error {}
