import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { Readable } from 'node:stream';
import { checkServerIdentity } from 'node:tls';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import ipaddr from 'ipaddr.js';
import { loadRustTransport } from './transport-rust.js';

export const timeoutMs = 20_000;
export const documentLimit = 5 * 1024 * 1024;
export const userAgent = 'Mozilla/5.0 (compatible; Snatch Reader/1.0)';
const responseLimit = 16 * 1024 * 1024;
const redirectLimit = 8;
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const rustPath = process.env.SNATCH_RUST_TRANSPORT;
const rustTransport = rustPath === undefined ? undefined : loadRustTransport(rustPath);
export const transportBackend = rustTransport === undefined ? 'typescript' : 'rust';
const serviceHosts = new Set(['app', 'browser', 'postgres']);
const globalV6 = ipaddr.IPv6.parse('2000::');
const specialV6 = [
  ipaddr.IPv6.parseCIDR('2001::/23'),
  ipaddr.IPv6.parseCIDR('2002::/16'),
  ipaddr.IPv6.parseCIDR('3fff::/20'),
];

export class BlockedDestination extends Error {}

export function httpUrl(value: string, base?: URL): URL {
  if (value.length > 8192) throw new BlockedDestination('URL too long');
  const url = new URL(value, base);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new BlockedDestination('Only HTTP(S) URLs without credentials are allowed');
  }
  url.hash = '';
  if (url.href.length > 8192) throw new BlockedDestination('URL too long');
  return url;
}

function hostname(url: URL): string {
  return url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
}

function isPublic(address: ipaddr.IPv4 | ipaddr.IPv6): boolean {
  if (address.range() !== 'unicast') return false;
  if (address instanceof ipaddr.IPv4) return true;
  return address.match(globalV6, 3) && specialV6.every(([ip, prefix]) => !address.match(ip, prefix));
}

async function resolveAll(host: string) {
  const family = isIP(host);
  return family ? [{ address: host, family }] : lookup(host, { all: true });
}

export interface HttpResponse {
  url: URL;
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

export type ReadHop = (url: URL, signal: AbortSignal, read: () => Promise<HttpResponse>) => Promise<HttpResponse>;

interface ReadOptions {
  headersUrl?: URL;
  limit: number;
  sameOrigin?: boolean;
  method?: 'GET' | 'HEAD';
  headers?: Record<string, string>;
  readHop?: ReadHop;
}

type RequestOptions = ReadOptions | (Omit<ReadOptions, 'method'> & { method: 'POST'; body: string });

type Policy = 'fetch' | 'webhook';

function destinationGuard(signal: AbortSignal, browserEndpoint: string, policy: Policy) {
  const allowPrivate = (policy === 'fetch' ? process.env.ALLOW_PRIVATE_FETCH : process.env.ALLOW_PRIVATE_WEBHOOKS) === 'true';
  const browser = new URL(browserEndpoint);
  const browserHost = hostname(browser);
  const browserPort = Number(browser.port || (browser.protocol === 'wss:' ? 443 : 80));
  const ownAddresses = new Set(Object.values(networkInterfaces()).flatMap((interfaces) =>
    (interfaces ?? []).filter(({ internal }) => !internal).map(({ address }) => ipaddr.process(address).toString()),
  ));
  let serviceAddresses: Promise<Set<string>> | undefined;

  return async function targets(url: URL): Promise<string[]> {
    const host = hostname(url);
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    const serviceName = host.endsWith('.') ? host.slice(0, -1) : host;
    if (serviceHosts.has(serviceName) || (host === browserHost && port === browserPort)) {
      throw new BlockedDestination('Internal service');
    }
    const addresses = await abortable(signal, resolveAll(host));
    if (!addresses.length) throw new BlockedDestination('Host did not resolve');
    if (allowPrivate) {
      serviceAddresses ??= Promise.all([...serviceHosts, browserHost].map((name) =>
        resolveAll(name).catch(() => []),
      )).then((groups) => new Set(groups.flat().map(({ address }) => ipaddr.process(address).toString())));
    }
    const services = serviceAddresses ? await abortable(signal, serviceAddresses) : undefined;
    for (const { address } of addresses) {
      const ip = ipaddr.process(address);
      const normalized = ip.toString();
      if (ownAddresses.has(normalized) || (!allowPrivate && !isPublic(ip))) {
        throw new BlockedDestination('Disallowed address');
      }
      if (services?.has(normalized) && (ip.range() !== 'loopback' || port === browserPort)) {
        throw new BlockedDestination('Internal service address');
      }
      if (ip.range() === 'loopback' && (port === 3000 || port === Number(process.env.PORT))) {
        throw new BlockedDestination('Local app endpoint');
      }
    }
    return addresses.slice(0, 4).map(({ address }) => address);
  }

}

export async function validateDestination(value: string, policy: Policy) {
  const guard = destinationGuard(AbortSignal.timeout(timeoutMs), process.env.BROWSER_URL || 'ws://browser:3001/', policy);
  await guard(httpUrl(value));
}

export async function postResource(value: string, options: { policy: Policy; headers: Record<string, string>; body: string; limit: number }) {
  const signal = AbortSignal.timeout(timeoutMs);
  const url = httpUrl(value);
  const addresses = await destinationGuard(signal, process.env.BROWSER_URL || 'ws://browser:3001/', options.policy)(url);
  const response = await connect(url, addresses, signal, { ...options, method: 'POST' });
  try {
    const status = response.statusCode ?? 0;
    const body = status >= 200 && status < 300 && options.limit > 0 ? await readBody(response, options.limit) : Buffer.alloc(0);
    return { status, body };
  } finally {
    response.destroy();
  }
}

export function transport(signal: AbortSignal, browserEndpoint: string, budget = responseLimit) {
  const targets = destinationGuard(signal, browserEndpoint, 'fetch');
  const rustRead = rustTransport?.(budget);
  let remaining = budget;
  function consume(size: number) {
    remaining -= size;
    if (remaining < 0) throw new Error('Ingestion transfer limit exceeded');
  }

  return async function read(url: URL, options: ReadOptions): Promise<HttpResponse> {
    const origin = url.origin;
    for (let redirects = 0; redirects <= redirectLimit; redirects++) {
      signal.throwIfAborted();
      const addresses = await targets(url);
      const hopOptions = options.headersUrl && options.headersUrl.href !== url.href
        ? { ...options, headers: undefined } : options;
      const read = () => rustRead
        ? rustRead(url, addresses, signal, hopOptions)
        : readHop(url, addresses, signal, hopOptions, consume);
      const response = await (options.readHop ? options.readHop(url, signal, read) : read());
      const location = response.headers.location;
      if (!redirectStatuses.has(response.status) || !location) return response;
      url = httpUrl(location, url);
      if (options.sameOrigin && url.origin !== origin) {
        throw new BlockedDestination('Cross-origin subresource redirect');
      }
    }
    throw new Error('Redirect limit exceeded');
  };
}

export type Transport = ReturnType<typeof transport>;

async function readHop(url: URL, addresses: string[], signal: AbortSignal, options: ReadOptions, consume: (size: number) => void): Promise<HttpResponse> {
  const response = await connect(url, addresses, signal, options);
  try {
    const status = response.statusCode ?? 0;
    const body = redirectStatuses.has(status) && response.headers.location
      ? Buffer.alloc(0) : await readBody(response, options.limit, consume,
        options.method === 'HEAD' || status === 204 || status === 304);
    return { url, status, headers: response.headers, body };
  } finally {
    response.destroy();
  }
}

async function connect(url: URL, addresses: string[], signal: AbortSignal, options: RequestOptions): Promise<IncomingMessage> {
  for (let index = 0; index < addresses.length; index++) {
    try {
      return await connectTo(url, addresses[index], signal, options);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (index === addresses.length - 1 || !['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH'].includes(code ?? '')) {
        throw error;
      }
    }
  }
  throw new BlockedDestination('No usable address');
}

function connectTo(url: URL, address: string, signal: AbortSignal, options: RequestOptions): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
    // Keep the original HTTP Host and TLS identity, but connect only to the checked address.
    request(url, {
      hostname: address,
      ...(url.protocol === 'https:' && !isIP(hostname(url)) ? { servername: hostname(url) } : {}),
      checkServerIdentity: (_name, cert) => checkServerIdentity(hostname(url), cert),
      agent: false,
      signal,
      maxHeaderSize: 32 * 1024,
      method: options.method ?? 'GET',
      headers: {
        ...options.headers,
        'accept-encoding': 'gzip, deflate, br',
        'user-agent': userAgent,
        host: url.host,
      },
    }, resolve).once('error', reject).end(options.method === 'POST' ? options.body : undefined);
  });
}

async function readBody(response: IncomingMessage, limit: number, consume?: (size: number) => void, withoutBody = false): Promise<Buffer> {
  if (Number(response.headers['content-length']) > limit) throw new Error('Response too large');
  if (withoutBody) return Buffer.alloc(0);
  const encoding = response.headers['content-encoding']?.trim().toLowerCase();
  let stream: Readable = response;
  if (encoding && encoding !== 'identity') {
    const decoder = encoding === 'gzip' || encoding === 'x-gzip' ? createGunzip()
      : encoding === 'deflate' ? createInflate()
        : encoding === 'br' ? createBrotliDecompress() : undefined;
    if (!decoder) throw new Error('Unsupported content encoding');
    const encoded = Readable.from((async function* () {
      let bytes = 0;
      for await (const chunk of response) {
        bytes += chunk.length;
        if (bytes > limit) throw new Error('Encoded response too large');
        yield chunk;
      }
    })());
    encoded.on('error', (error) => decoder.destroy(error));
    decoder.once('close', () => encoded.destroy());
    stream = encoded.pipe(decoder);
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    consume?.(chunk.length);
    if (bytes > limit) throw new Error('Response too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

export function abortable<T>(signal: AbortSignal, task: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    void task.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
