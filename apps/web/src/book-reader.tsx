import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { api, bookPath, write, type Book, type BookPosition } from './api';
import { ErrorMessage, Icon } from './ui';

const PdfReader = lazy(() => import('./pdf-reader'));
const EpubReader = lazy(() => import('./epub-reader'));

export type BookViewProps = {
  book: Book;
  position?: BookPosition;
  save: (position: BookPosition) => void;
  theme: 'Light' | 'Dark' | 'Sepia';
  width: 'Narrow' | 'Comfortable' | 'Wide';
  size: number;
};

type Progress = {
  position: BookPosition;
  timer?: number;
  writing?: Promise<void>;
};
const pending = new Map<string, Progress>();

async function persist(id: string, entry: Progress): Promise<void> {
  if (entry.writing) return entry.writing;
  window.clearTimeout(entry.timer);
  const position = entry.position;
  entry.writing = (async () => {
    try {
      await write(bookPath(id) + '/progress', 'PATCH', position, true);
      if (position === entry.position) pending.delete(id);
    } catch (cause) {
      if (position === entry.position) throw cause;
    } finally {
      entry.writing = undefined;
    }
    if (position !== entry.position) await persist(id, entry);
  })();
  return entry.writing;
}

export function BookReader({ id, heading, movedFocus, status, tags, theme, width, size }: {
  id: string; heading: React.RefObject<HTMLHeadingElement | null>;
  movedFocus: boolean; status: string; tags: string[];
} & Pick<BookViewProps, 'theme' | 'width' | 'size'>) {
  const [result, setResult] = useState<{ book: Book } | { error: string }>();
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState('');
  const initial = useRef(pending.get(id)?.position);
  const mounted = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    api<Book>(bookPath(id), { signal: controller.signal }).then((book) => {
      if (!controller.signal.aborted) setResult({ book });
    }).catch((cause) => {
      if (!controller.signal.aborted) setResult({ error: (cause as Error).message });
    });
    return () => controller.abort();
  }, [id, attempt, status]);

  useEffect(() => { if (movedFocus) heading.current?.focus({ preventScroll: true }); }, [heading, movedFocus, result]);

  function flush() {
    const entry = pending.get(id);
    if (!entry) return;
    void persist(id, entry).then(() => { if (mounted.current) setError(''); })
      .catch(() => { if (mounted.current) setError('Reading position could not be saved.'); });
  }

  useEffect(() => {
    mounted.current = true;
    const onVisibility = () => { if (document.visibilityState === 'hidden') flush(); };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      mounted.current = false;
      document.removeEventListener('visibilitychange', onVisibility);
      flush();
    };
  }, [id]);

  function save(position: BookPosition) {
    const entry = pending.get(id) ?? { position };
    entry.position = position;
    window.clearTimeout(entry.timer);
    entry.timer = window.setTimeout(flush, 300);
    pending.set(id, entry);
  }

  if (!result) return <p className="book-state" role="status">Opening book...</p>;
  if ('error' in result) return <div className="book-state"><ErrorMessage message={result.error} /><button className="button" onClick={() => { setResult(undefined); setAttempt(attempt + 1); }}>Try again</button></div>;
  const { book } = result;
  const View = book.kind === 'pdf' ? PdfReader : EpubReader;
  return <>
    <header className="book-heading">
      {book.hasCover && <img src={'/api' + bookPath(id) + '/cover'} alt="" />}
      <div><h1 ref={heading} tabIndex={-1}>{book.title}</h1>{book.author && <p>{book.author}</p>}{tags.length > 0 && <ul className="chips" aria-label="Book tags">{tags.map((tag) => <li key={tag}>{tag}</li>)}</ul>}</div>
      <a className="button" href={'/api' + bookPath(id) + '/file'} download={book.filename}><Icon name="external" size={15} /> Download {book.kind.toUpperCase()}</a>
    </header>
    {error && <div className="progress-error"><ErrorMessage message={error} /><button className="quiet-button" onClick={flush}>Retry</button></div>}
    <Suspense fallback={<p className="book-state" role="status">Loading {book.kind.toUpperCase()} reader...</p>}>
      <View book={book} theme={theme} width={width} size={size} position={initial.current} save={save} />
    </Suspense>
  </>;
}
