import { execFile } from 'node:child_process';
import { open } from 'node:fs/promises';
import { resolve } from 'node:path';
import { TextDecoder } from 'node:util';
import { crc32 } from 'node:zlib';
import type { Readable } from 'node:stream';
import { parse } from 'parse5';
import type { DefaultTreeAdapterTypes } from 'parse5';
import { SaxesParser } from 'saxes';
import type { SaxesTagNS } from 'saxes';
import { open as openZip } from 'yauzl';
import type { Entry, ZipFile } from 'yauzl';

export type BookKind = 'pdf' | 'epub';
export type Cover = { bytes: Buffer; type: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' };
export type ExtractedBook = { title: string | null; author: string | null; text: string; cover: Cover | null };
export type BookFormat = { kind: 'pdf'; pageCount: number } | { kind: 'epub'; pageCount: null };
export class InvalidBook extends Error {}

const mib = 1024 * 1024;
const textLimit = 500_000;
const coverLimit = 4 * mib;
const epubType = 'application/epub+zip';
const opfNamespace = 'http://www.idpf.org/2007/opf';
const dcNamespace = 'http://purl.org/dc/elements/1.1/';
const containerNamespace = 'urn:oasis:names:tc:opendocument:xmlns:container';
const normalize = (text: string) => text.replaceAll('\0', '').trim();
const metadata = (text: string) => normalize(text).replace(/\s+/g, ' ').slice(0, 512).toWellFormed() || null;
const searchText = (text: string) => normalize(text).slice(0, textLimit).toWellFormed();

function poppler(command: 'pdfinfo' | 'pdftotext' | 'pdftoppm', args: string[], maxBuffer: number) {
  const limited = process.platform === 'linux';
  return new Promise<Buffer>((done, fail) => {
    execFile(limited ? 'prlimit' : command,
      limited ? ['--as=1073741824', '--', command, ...args] : args,
      { encoding: 'buffer', timeout: 12_000, killSignal: 'SIGKILL', maxBuffer, env: { PATH: process.env.PATH, LC_ALL: 'C' } },
      (error, output) => error ? fail(error) : done(output));
  });
}

async function pdfInfo(path: string) {
  const result = await poppler('pdfinfo', ['-enc', 'UTF-8', path], 64 * 1024);
  const fields = new Map(result.toString('utf8').split('\n').flatMap((line) => {
    const match = /^([A-Za-z ]+):[\t ]*(.*)$/.exec(line);
    return match?.[1] && match[2] !== undefined ? [[match[1], match[2]] as const] : [];
  }));
  const pageCount = Number(fields.get('Pages'));
  if (fields.get('Encrypted') !== 'no' || !Number.isInteger(pageCount) || pageCount < 1 || pageCount > 100_000) {
    throw new InvalidBook();
  }
  return { pageCount, title: metadata(fields.get('Title') ?? ''), author: metadata(fields.get('Author') ?? '') };
}

function archiveEntries(zip: ZipFile): Promise<Map<string, Entry>> {
  return new Promise((done, fail) => {
    const entries = new Map<string, Entry>();
    let bytes = 0;
    if (zip.entryCount > 2048) return fail(new InvalidBook());
    zip.on('error', fail);
    zip.once('end', () => done(entries));
    zip.on('entry', (entry: Entry) => {
      const path = entry.fileName;
      bytes += entry.uncompressedSize;
      const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
      if (bytes > 256 * mib || entry.uncompressedSize > 32 * mib || entry.isEncrypted() ||
          ![0, 8].includes(entry.compressionMethod) || entries.has(path) || path.length > 1024 ||
          /\p{Cc}/u.test(path) || path.replace(/\/$/, '').split('/').some((part) => !part || part === '.') ||
          (mode !== 0 && mode !== 0o100000 && mode !== 0o040000)) {
        return fail(new InvalidBook());
      }
      entries.set(path, entry);
      zip.readEntry();
    });
    zip.readEntry();
  });
}

async function readEntry(zip: ZipFile, entry: Entry, capture: boolean): Promise<Buffer> {
  const stream = await new Promise<Readable>((done, fail) => {
    zip.openReadStream(entry, (error, value) => error ? fail(error) : done(value));
  });
  const chunks: Buffer[] = [];
  let size = 0;
  let checksum = 0;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > entry.uncompressedSize) throw new InvalidBook();
    checksum = crc32(chunk, checksum);
    if (capture) chunks.push(chunk);
  }
  if (size !== entry.uncompressedSize || checksum !== entry.crc32) throw new InvalidBook();
  return capture ? Buffer.concat(chunks, size) : Buffer.alloc(0);
}

async function withArchive<T>(path: string, run: (zip: ZipFile, entries: Map<string, Entry>) => Promise<T>): Promise<T> {
  const zip = await new Promise<ZipFile>((done, fail) => {
    openZip(path, { lazyEntries: true, autoClose: false, validateEntrySizes: true, strictFileNames: true },
      (error, value) => error ? fail(error) : done(value));
  });
  try {
    return await run(zip, await archiveEntries(zip));
  } finally {
    zip.close();
  }
}

function xml(bytes: Buffer, onTag: (tag: SaxesTagNS, depth: number) => void, onText?: (value: string) => void, onClose?: (depth: number) => void) {
  const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const parser = new SaxesParser({ xmlns: true });
  let depth = 0;
  parser.on('doctype', () => { throw new InvalidBook(); });
  parser.on('opentag', (tag) => {
    if (++depth > 64) throw new InvalidBook();
    onTag(tag, depth);
  });
  if (onText) {
    parser.on('text', onText);
    parser.on('cdata', onText);
  }
  parser.on('closetag', () => {
    onClose?.(depth);
    depth--;
  });
  parser.write(source).close();
}

async function requiredEntry(zip: ZipFile, entries: Map<string, Entry>, name: string, limit: number) {
  const entry = entries.get(name);
  if (!entry || entry.uncompressedSize < 1 || entry.uncompressedSize > limit) throw new InvalidBook();
  return readEntry(zip, entry, true);
}

function internalPath(href: string, from: string) {
  if (!href) return null;
  try {
    const root = new URL('https://epub.invalid/');
    const base = new URL(from.split('/').map(encodeURIComponent).join('/'), root);
    const target = new URL(href, base);
    if (target.origin !== root.origin || /^[a-z][a-z\d+.-]*:|^[/\\]{2}/i.test(href)) return null;
    const segments = target.pathname.slice(1).split('/').map(decodeURIComponent);
    return segments.some((segment) => !segment || /[\\/\p{Cc}]/u.test(segment)) ? null : segments.join('/');
  } catch {
    return null;
  }
}

type ManifestItem = { href: string; type: string; properties: string[] };
type EpubPackage = { title: string | null; author: string | null; coverPath: string | null; chapters: string[]; metadataEntries: string[] };

async function epubPackage(zip: ZipFile, entries: Map<string, Entry>): Promise<EpubPackage> {
  const marker = entries.get('mimetype');
  if (marker?.relativeOffsetOfLocalHeader !== 0 || marker.compressionMethod !== 0 ||
      (await requiredEntry(zip, entries, 'mimetype', epubType.length)).toString('utf8') !== epubType) throw new InvalidBook();

  const containerPath = 'META-INF/container.xml';
  const container = await requiredEntry(zip, entries, containerPath, 64 * 1024);
  let packagePath: string | null = null;
  xml(container, (tag, depth) => {
    if (depth === 1 && (tag.local !== 'container' || tag.uri !== containerNamespace)) throw new InvalidBook();
    if (depth === 3 && tag.local === 'rootfile' && tag.uri === containerNamespace &&
        tag.attributes['media-type']?.value === 'application/oebps-package+xml') {
      packagePath ??= internalPath(tag.attributes['full-path']?.value ?? '', '');
    }
  });
  if (!packagePath) throw new InvalidBook();
  const opfPath: string = packagePath;
  const opf = await requiredEntry(zip, entries, opfPath, mib);
  const manifest = new Map<string, ManifestItem>();
  const spine: string[] = [];
  let section: string | undefined;
  let coverId: string | undefined;
  let capture: 'title' | 'author' | undefined;
  const found = { title: '', author: '' };
  xml(opf, (tag, depth) => {
    if (depth === 1 && (tag.local !== 'package' || tag.uri !== opfNamespace)) throw new InvalidBook();
    if (depth === 2 && tag.uri === opfNamespace) section = tag.local;
    if (depth !== 3) return;
    const attr = (name: string) => tag.attributes[name]?.value;
    if (section === 'metadata') {
      if (tag.uri === dcNamespace && tag.local === 'title' && !found.title) capture = 'title';
      if (tag.uri === dcNamespace && tag.local === 'creator' && !found.author) capture = 'author';
      if (tag.uri === opfNamespace && tag.local === 'meta' && attr('name') === 'cover') coverId = attr('content');
    }
    if (tag.uri !== opfNamespace) return;
    if (section === 'manifest' && tag.local === 'item') {
      const id = attr('id');
      const href = internalPath(attr('href') ?? '', opfPath);
      if (id && href) manifest.set(id, { href, type: attr('media-type') ?? '', properties: (attr('properties') ?? '').split(/\s+/) });
    }
    if (section === 'spine' && tag.local === 'itemref') spine.push(attr('idref') ?? '');
  }, (value) => {
    if (capture && found[capture].length < 512) found[capture] += value.slice(0, 512 - found[capture].length);
  }, (depth) => {
    if (depth === 3) capture = undefined;
    if (depth === 2) section = undefined;
  });
  const chapters = [...new Set(spine.flatMap((id) => {
    const item = manifest.get(id);
    return item && ['application/xhtml+xml', 'text/html'].includes(item.type) && entries.has(item.href) ? [item.href] : [];
  }))];
  if (!chapters.length) throw new InvalidBook();
  const candidate = [...manifest.values()].find(({ properties }) => properties.includes('cover-image')) ?? manifest.get(coverId ?? '');
  return { title: metadata(found.title), author: metadata(found.author), coverPath: candidate?.href ?? null,
    chapters, metadataEntries: ['mimetype', containerPath, packagePath] };
}

const nonText = new Set(['head', 'script', 'style', 'svg', 'noscript', 'template', 'iframe', 'object']);
const blocks = new Set(['address', 'article', 'aside', 'blockquote', 'br', 'dd', 'div', 'dl', 'dt', 'figcaption', 'h1', 'h2',
  'h3', 'h4', 'h5', 'h6', 'hr', 'li', 'ol', 'p', 'pre', 'section', 'td', 'th', 'tr', 'ul']);

function chapterText(source: Buffer, limit: number): string {
  const stack: (DefaultTreeAdapterTypes.ChildNode | '\n')[] = [...parse(source.toString('utf8')).childNodes].reverse();
  let text = '';
  while (stack.length && text.length < limit) {
    const node = stack.pop()!;
    if (node === '\n') text += '\n';
    else if (node.nodeName === '#text' && 'value' in node) text += node.value.slice(0, limit - text.length);
    else if ('childNodes' in node && 'tagName' in node && !nonText.has(node.tagName)) {
      if (blocks.has(node.tagName)) {
        text += '\n';
        stack.push('\n');
      }
      for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]!);
    }
  }
  return text.replace(/[\t\r ]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
}

function rasterCover(bytes: Buffer): Cover | null {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return { bytes, type: 'image/png' };
  if (bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return { bytes, type: 'image/jpeg' };
  if (['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) return { bytes, type: 'image/gif' };
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return { bytes, type: 'image/webp' };
  return null;
}

export async function validateBook(path: string): Promise<BookFormat> {
  const file = await open(path, 'r');
  const prefix = Buffer.alloc(8);
  try {
    await file.read(prefix);
  } finally {
    await file.close();
  }
  try {
    if (/^%PDF-[12]\.\d/.test(prefix.toString('ascii'))) {
      const { pageCount } = await pdfInfo(path);
      return { kind: 'pdf', pageCount };
    }
    if (prefix.readUInt32LE(0) === 0x04034b50) {
      await withArchive(path, async (zip, entries) => {
        const { metadataEntries } = await epubPackage(zip, entries);
        for (const [name, entry] of entries) {
          if (!metadataEntries.includes(name)) await readEntry(zip, entry, false);
        }
      });
      return { kind: 'epub', pageCount: null };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw error;
    throw new InvalidBook();
  }
  throw new InvalidBook();
}

export async function extractBook(path: string, format: BookFormat): Promise<ExtractedBook> {
  path = resolve(path);
  if (format.kind === 'pdf') {
    const { title, author } = await pdfInfo(path);
    const text = await poppler('pdftotext', ['-enc', 'UTF-8', '-nopgbrk', path, '-'], 16 * mib);
    const cover = await poppler('pdftoppm', ['-f', '1', '-l', '1', '-singlefile', '-scale-to', '480', '-png', path], coverLimit)
      .then(rasterCover).catch(() => null);
    return { title, author, text: searchText(text.toString('utf8')), cover };
  }
  return withArchive(path, async (zip, entries) => {
    const { title, author, chapters, coverPath } = await epubPackage(zip, entries);
    let text = '';
    let bytes = 0;
    for (const chapter of chapters) {
      const entry = entries.get(chapter)!;
      if (entry.uncompressedSize > 2 * mib) continue;
      bytes += entry.uncompressedSize;
      if (bytes > 24 * mib || text.length >= textLimit) break;
      const content = await readEntry(zip, entry, true);
      text += chapterText(content, textLimit - text.length) + '\n\n';
    }
    const coverEntry = coverPath ? entries.get(coverPath) : undefined;
    const cover = coverEntry && coverEntry.uncompressedSize <= coverLimit
      ? rasterCover(await readEntry(zip, coverEntry, true)) : null;
    return { title, author, text: searchText(text), cover };
  });
}
