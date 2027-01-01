import { X509Certificate } from 'node:crypto';
import { validateHeaderValue } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';
import { createRequire } from 'node:module';
import { isAbsolute } from 'node:path';
import { getCACertificates } from 'node:tls';

type Header = [name: string, value: Buffer];
interface NativeHop {
  url: string;
  addresses: string[];
  head: boolean;
  headers: Header[];
  limit: number;
}
interface RustTransportModule {
  RustTransferBudget: new (bytes: number) => object;
  RustHttpClient: new (roots: Buffer[]) => {
    read(input: NativeHop, budget: object, signal: AbortSignal): Promise<{
      status: number;
      headers: Header[];
      body: Buffer;
    }>;
  };
}

const singleHeaders = new Set([
  'age', 'authorization', 'content-length', 'content-type', 'etag', 'expires', 'from', 'host',
  'if-modified-since', 'if-unmodified-since', 'last-modified', 'location', 'max-forwards',
  'proxy-authorization', 'referer', 'retry-after', 'server', 'user-agent',
]);

function incomingHeaders(pairs: Header[]): IncomingHttpHeaders {
  const headers: IncomingHttpHeaders = Object.create(null);
  for (const [name, bytes] of pairs) {
    const value = bytes.toString('latin1');
    if (name === 'set-cookie') (headers[name] ??= []).push(value);
    else if (headers[name] === undefined) headers[name] = value;
    else if (!singleHeaders.has(name)) headers[name] += (name === 'cookie' ? '; ' : ', ') + value;
  }
  return headers;
}

export function loadRustTransport(path: string) {
  if (!isAbsolute(path) || !path.endsWith('.node')) {
    throw new Error('SNATCH_TEST_RUST_ADDON must be an absolute path to a .node file');
  }
  const require = createRequire(import.meta.url);
  const native: RustTransportModule = require(path);
  if (typeof native.RustHttpClient !== 'function' || typeof native.RustTransferBudget !== 'function' ||
      typeof native.RustHttpClient.prototype.read !== 'function') {
    throw new Error('Invalid Snatch Rust transport module');
  }
  const client = new native.RustHttpClient(getCACertificates('default').map((pem) => new X509Certificate(pem).raw));
  return (bytes: number) => {
    const budget = new native.RustTransferBudget(bytes);
    return async (url: URL, addresses: string[], signal: AbortSignal, options: {
      method?: 'GET' | 'HEAD'; limit: number; headers?: Record<string, string>;
    }) => {
      const headers = Object.entries(options.headers ?? {}).map(([name, value]): Header => {
        validateHeaderValue(name, value);
        return [name, Buffer.from(value, 'latin1')];
      });
      try {
        const response = await client.read({ url: url.href, addresses, head: options.method === 'HEAD',
          headers, limit: options.limit }, budget, signal);
        return { url, status: response.status, headers: incomingHeaders(response.headers), body: response.body };
      } catch (error) {
        signal.throwIfAborted();
        throw error;
      }
    };
  };
}
