import { EPUB } from 'foliate-js/epub.js';
import { ZipReader, BlobReader, TextWriter, BlobWriter } from 'foliate-js/vendor/zip.js';

const zipOptions = { useWebWorkers: false, useCompressionStream: true };
const tags = new Set('a abbr b bdi bdo blockquote br caption cite code col colgroup dd del div dl dt em figcaption figure h1 h2 h3 h4 h5 h6 hr i img ins kbd li mark ol p pre q rp rt ruby s samp section small span strong sub sup table tbody td tfoot th thead tr u ul var wbr'.split(' '));
const discard = new Set('audio base embed form iframe input link math meta noscript object script select style svg template textarea video'.split(' '));
const imageTypes: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif' };
const archiveOrigin = 'https://epub.invalid';
const maxEntryBytes = 16 * 1024 * 1024;

function localPath(address: string, chapter: string) {
  if (!address || /^[a-z][a-z0-9+.-]*:|^[/\\]{2}/i.test(address)) return null;
  try {
    const base = archiveOrigin + '/' + chapter.split('/').map(encodeURIComponent).join('/');
    const url = new URL(address, base);
    return url.origin === archiveOrigin && !url.search ? decodeURIComponent(url.pathname.slice(1)) : null;
  } catch {
    return null;
  }
}

export const chapterPolicy = "default-src 'none'; img-src blob:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

export function chapterDocument(html: string) {
  return '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' + chapterPolicy + '"></head><body>' + html + '</body></html>';
}

export async function openEpub(blob: Blob) {
  const zip = new ZipReader(new BlobReader(blob));
  const entries = new Map((await zip.getEntries()).filter((entry) => !entry.directory).map((entry) => [entry.filename, entry]));
  const entryFor = (name: string) => {
    const entry = entries.get(name);
    if (entry && entry.uncompressedSize > maxEntryBytes) throw new Error('An EPUB resource is too large to open.');
    return entry;
  };
  const loadText = async (name: string) => (await entryFor(name)?.getData(new TextWriter(), zipOptions)) ?? null;
  const book = await new EPUB({
    loadText: async (name) => {
      const xml = await loadText(name);
      if (xml && /<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('EPUB metadata must not declare a document type or entities.');
      return xml;
    },
    loadBlob: async () => null,
    getSize: (name) => entries.get(name)?.uncompressedSize ?? 0,
  }).init();
  if (!book.sections.length) throw new Error('This EPUB has no readable chapters.');

  async function chapter(index: number) {
    const path = book.sections[index].id;
    const markup = await loadText(path);
    if (markup === null) throw new Error('This EPUB chapter is missing.');
    // Template contents are inert during parsing. Copy only known HTML and raster images.
    const input = document.createElement('template');
    input.innerHTML = markup;
    const output = document.createElement('template');
    const images = new Map<string, Promise<string | null>>();
    const urls: string[] = [];
    const release = () => urls.forEach((url) => URL.revokeObjectURL(url));
    const tasks: Promise<void>[] = [];

    function copy(from: ParentNode, to: Element | DocumentFragment) {
      for (const node of from.childNodes) {
        if (node.nodeType === Node.TEXT_NODE) { to.append(node.textContent ?? ''); continue; }
        if (!(node instanceof Element) || node.namespaceURI !== 'http://www.w3.org/1999/xhtml' || discard.has(node.localName)) continue;
        if (!tags.has(node.localName)) { copy(node, to); continue; }
        const element = document.createElement(node.localName);
        for (const name of ['lang', 'dir', 'alt', 'title', 'colspan', 'rowspan', 'scope', 'start', 'value', 'width', 'height']) {
          const value = node.getAttribute(name);
          if (value !== null) element.setAttribute(name, value);
        }
        if (node.localName === 'img') {
          const filename = localPath(node.getAttribute('src') ?? '', path);
          const extension = filename?.split('.').at(-1)?.toLowerCase() ?? '';
          const type = Object.hasOwn(imageTypes, extension) ? imageTypes[extension] : undefined;
          if (!filename || !type) continue;
          if (!images.has(filename)) {
            images.set(filename, (async () => {
              const bytes = await entryFor(filename)?.getData(new BlobWriter(type), zipOptions);
              if (!bytes) return null;
              const url = URL.createObjectURL(bytes);
              urls.push(url);
              return url;
            })());
          }
          tasks.push(images.get(filename)!.then((url) => { if (url) element.setAttribute('src', url); else element.remove(); }));
        }
        to.append(element);
        copy(node, element);
      }
    }

    // An XHTML body parsed in a template can contain the head's title as a top-level node.
    input.content.querySelectorAll('title').forEach((element) => element.remove());
    try {
      copy(input.content, output.content);
      const work = await Promise.allSettled(tasks);
      const failed = work.find((task) => task.status === 'rejected');
      if (failed) throw failed.reason;
      return { html: chapterDocument(output.innerHTML), release };
    } catch (cause) {
      await Promise.allSettled(tasks);
      release();
      throw cause;
    }
  }
  return { sections: book.sections, chapter, resolve: (cfi: string) => book.resolveCFI(cfi) };
}
