import { useEffect, useRef, useState } from 'react';
import { fromRange, joinIndir } from 'foliate-js/epubcfi.js';
import { bookPath, request } from './api';
import type { BookViewProps } from './book-reader';
import { openEpub } from './epub-content';
import { ErrorMessage, Icon } from './ui';

type Epub = Awaited<ReturnType<typeof openEpub>>;
const widths = { Narrow: '37rem', Comfortable: '47rem', Wide: '61rem' } as const;
const readingInset = 12;

function visibleText(doc: Document, height: number) {
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  const range = doc.createRange();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const length = node.textContent?.length ?? 0;
    if (!length || !node.textContent?.trim()) continue;
    range.selectNodeContents(node);
    const bounds = range.getBoundingClientRect();
    if (bounds.bottom <= readingInset || bounds.top >= height) continue;
    let left = 0;
    let right = length - 1;
    while (left < right) {
      const middle = Math.floor((left + right) / 2);
      range.setStart(node, middle);
      range.setEnd(node, middle + 1);
      if (range.getBoundingClientRect().bottom > readingInset) right = middle;
      else left = middle + 1;
    }
    range.setStart(node, left);
    range.collapse(true);
    return range;
  }
  return null;
}

function firstChapter(epub: Epub) {
  return Math.max(0, epub.sections.findIndex((section) => section.linear !== 'no'));
}

function chapterIndex(epub: Epub, cfi: string | null) {
  if (!cfi) return firstChapter(epub);
  // Match the current spine directly because Foliate's resolved index can include missing spine entries.
  const exact = epub.sections.findIndex((section) => section.cfi === cfi || cfi.startsWith(section.cfi.slice(0, -1) + '!'));
  return exact >= 0 ? exact : firstChapter(epub);
}

export default function EpubReader({ book, position, save, theme, width, size }: BookViewProps) {
  const [epub, setEpub] = useState<Epub>();
  const [chapter, setChapter] = useState(0);
  const [content, setContent] = useState<{ chapter: number; html: string }>();
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState<Document>();
  const iframe = useRef<HTMLIFrameElement>(null);
  const current = useRef(position && 'cfi' in position ? position.cfi : book.cfi);
  const saveRef = useRef(save);
  saveRef.current = save;

  useEffect(() => {
    const abort = new AbortController();
    void (async () => {
      try {
        const response = await request(bookPath(book.id) + '/file', { signal: abort.signal });
        const opened = await openEpub(await response.blob());
        if (abort.signal.aborted) return;
        setChapter(chapterIndex(opened, current.current));
        setEpub(opened);
      } catch (cause) {
        if (!abort.signal.aborted) setError((cause as Error).message);
      }
    })();
    return () => abort.abort();
  }, [book.id]);

  useEffect(() => {
    if (!epub) return;
    let active = true;
    let release: (() => void) | undefined;
    setContent(undefined);
    setLoaded(undefined);
    setError('');
    epub.chapter(chapter).then((document) => {
      if (!active) document.release();
      else { release = document.release; setContent({ chapter, html: document.html }); }
    }).catch((cause) => { if (active) setError((cause as Error).message); });
    return () => { active = false; release?.(); };
  }, [epub, chapter]);

  useEffect(() => {
    if (!loaded || !iframe.current) return;
    const computed = getComputedStyle(iframe.current);
    const token = (name: string) => computed.getPropertyValue(name).trim();
    const style = loaded.createElement('style');
    style.textContent =
      `html{background:${token('--paper')};color:${token('--ink')};color-scheme:${computed.colorScheme};
        font:${token('--reading-weight')} ${size}px/${token('--reading-leading')} ${token('--serif')};
        font-synthesis:none;letter-spacing:${token('--reading-tracking')}}
` +
      `body{max-width:${widths[width]};margin:0 auto;padding:1.1rem clamp(.9rem, 4vw, 2.5rem) 3rem;overflow-wrap:anywhere}
` +
      'img{max-width:100%;height:auto}table{max-width:100%}td,th{padding:.2em .4em}pre{white-space:pre-wrap}';
    loaded.head.append(style);
    return () => style.remove();
  }, [loaded, size, theme, width]);

  useEffect(() => {
    if (!epub || !loaded || content?.chapter !== chapter) return;
    const frame = iframe.current?.contentWindow;
    if (!frame) return;
    const base = epub.sections[chapter].cfi;
    const saved = current.current;
    if (saved?.startsWith(base.slice(0, -1) + '!')) {
      try {
        const anchor = epub.resolve(saved).anchor(loaded);
        frame.scrollTo(0, frame.scrollY + anchor.getBoundingClientRect().top - readingInset);
      } catch { frame.scrollTo(0, 0); }
    }
    function updatePosition() {
      const range = frame!.scrollY ? visibleText(loaded!, frame!.innerHeight) : null;
      const cfi = range ? joinIndir(base, fromRange(range)) : frame!.scrollY ? current.current ?? base : base;
      if (cfi !== current.current) {
        current.current = cfi;
        saveRef.current({ cfi });
      }
    }
    frame.addEventListener('scroll', updatePosition);
    return () => frame.removeEventListener('scroll', updatePosition);
  }, [epub, chapter, content, loaded]);

  function go(index: number) {
    const next = epub?.sections[index];
    if (!next || index === chapter) return;
    current.current = next.cfi;
    save({ cfi: next.cfi });
    setChapter(index);
  }

  return <>
    {epub && <div className="book-controls" aria-label="EPUB navigation">
      <button className="icon-button" disabled={chapter === 0} aria-label="Previous chapter" onClick={() => go(chapter - 1)}><Icon name="left" /></button>
      <label>Chapter <select aria-label="Chapter" value={chapter} onChange={(event) => go(Number(event.target.value))}>
        {epub.sections.map((section, index) => <option key={section.cfi} value={index}>{index + 1} of {epub.sections.length}</option>)}
      </select></label>
      <button className="icon-button" disabled={chapter + 1 >= epub.sections.length} aria-label="Next chapter" onClick={() => go(chapter + 1)}><Icon name="right" /></button>
    </div>}
    {error ? <div className="book-state"><ErrorMessage message={error} /></div> : content?.chapter === chapter ? <iframe key={chapter} className="epub-frame" ref={iframe} title="EPUB chapter" sandbox="allow-same-origin" referrerPolicy="no-referrer" srcDoc={content.html} onLoad={(event) => {
      const doc = event.currentTarget.contentDocument;
      if (doc?.URL === 'about:srcdoc') setLoaded(doc);
    }} /> : <p className="book-state" role="status">Loading chapter...</p>}
  </>;
}
