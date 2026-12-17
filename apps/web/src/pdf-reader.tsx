import { useEffect, useRef, useState } from 'react';
import { AnnotationMode, getDocument, GlobalWorkerOptions, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { bookPath, request } from './api';
import type { BookViewProps } from './book-reader';
import { ErrorMessage, Icon } from './ui';

GlobalWorkerOptions.workerSrc = workerUrl;

export default function PdfReader({ book, position, save }: BookViewProps) {
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [page, setPage] = useState(() => Math.max(1, position && 'page' in position ? position.page : book.page ?? 1));
  const [width, setWidth] = useState(0);
  const [error, setError] = useState('');
  const [rendered, setRendered] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const abort = new AbortController();
    let task: ReturnType<typeof getDocument> | undefined;
    void (async () => {
      try {
        const response = await request(bookPath(book.id) + '/file', { signal: abort.signal });
        const data = await response.arrayBuffer();
        if (abort.signal.aborted) return;
        task = getDocument({ data, enableXfa: false, useWasm: false });
        const opened = await task.promise;
        if (abort.signal.aborted) return;
        setPage((current) => Math.min(current, opened.numPages));
        setPdf(opened);
      } catch (cause) {
        if (!abort.signal.aborted) setError((cause as Error).message);
      }
    })();
    return () => { abort.abort(); void task?.destroy().catch(() => undefined); };
  }, [book.id]);

  useEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const element = canvas.current;
    if (!pdf || !element || !width) return;
    let active = true;
    let render: RenderTask | undefined;
    setRendered(false);
    setError('');
    void (async () => {
      try {
        const content = await pdf.getPage(page);
        if (!active) return;
        const original = content.getViewport({ scale: 1 });
        const shown = content.getViewport({ scale: Math.min(width, 960) / original.width });
        const ratio = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(12000000 / (shown.width * shown.height)));
        element.width = Math.max(1, Math.round(shown.width * ratio));
        element.height = Math.max(1, Math.round(shown.height * ratio));
        element.style.width = shown.width + 'px';
        render = content.render({ canvas: element, viewport: shown, transform: [ratio, 0, 0, ratio, 0, 0], annotationMode: AnnotationMode.DISABLE });
        await render.promise;
        if (active) setRendered(true);
      } catch (cause) {
        if (active) setError((cause as Error).message);
      }
    })();
    return () => { active = false; render?.cancel(); };
  }, [pdf, page, width]);

  function go(next: number) {
    if (!pdf || !Number.isInteger(next) || next < 1 || next > pdf.numPages || next === page) return;
    setPage(next);
    scroller.current?.scrollTo(0, 0);
    save({ page: next });
  }

  return <>
    {pdf && <div className="book-controls" aria-label="PDF navigation">
      <button className="icon-button" aria-label="Previous page" onClick={() => go(page - 1)} disabled={page <= 1}><Icon name="left" /></button>
      <form onSubmit={(event) => { event.preventDefault(); const input = event.currentTarget.elements.namedItem('page') as HTMLInputElement; go(input.valueAsNumber); }}>
        <label>Page <input key={page} name="page" type="number" min="1" max={pdf.numPages} defaultValue={page} required aria-label="Page number" /></label>
        <span> of {pdf.numPages}</span>
      </form>
      <button className="icon-button" aria-label="Next page" onClick={() => go(page + 1)} disabled={page >= pdf.numPages}><Icon name="right" /></button>
    </div>}
    <div className="pdf-scroll" ref={scroller} tabIndex={0} aria-label="PDF content">
      {error ? <ErrorMessage message={error} /> : !rendered && <p className="book-state" role="status">Loading page {page}...</p>}
      <canvas ref={canvas} hidden={!rendered} aria-label={'PDF page ' + page} />
    </div>
  </>;
}
