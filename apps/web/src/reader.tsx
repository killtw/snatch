import DOMPurify from 'dompurify';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type UIEvent } from 'react';
import { isBook, itemLabel, itemPath, webUrl, write, type Item, type Triage } from './api';
import { BookReader } from './book-reader';
import { AskPanel, Summary, type ArticleAi } from './ai-panel';
import { widths, type Preferences } from './reading-preferences';
import { ErrorMessage, Icon, ThemeSelect } from './ui';

function cleanArticle(html: string, kind: Item['kind']) {
  const article = DOMPurify.sanitize(html, {
    RETURN_DOM_FRAGMENT: true,
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['button', 'form', 'input', 'textarea', 'select', 'style', 'iframe', 'video', 'audio', 'source', 'picture'],
    FORBID_ATTR: ['style', 'srcset', 'sizes', 'ping', 'autofocus', 'name', 'id'],
  });
  if (!article) return '';
  article.querySelectorAll('img').forEach((img) => {
    const src = webUrl(img.getAttribute('src') ?? '');
    if (!src) { img.remove(); return; }
    img.setAttribute('referrerpolicy', kind === 'email' ? 'no-referrer' : 'strict-origin');
    img.setAttribute('loading', 'lazy');
  });
  article.querySelectorAll('a').forEach((link) => {
    if (!webUrl(link.getAttribute('href') ?? '')) { link.removeAttribute('href'); return; }
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
  });
  const template = document.createElement('template');
  template.content.append(article);
  return template.innerHTML;
}


export function Reader({ item, busy, back, patch, tags, refetch, fetchFullContent, paste, movedFocus, ai, prefs, changePreferences, sourceName, createdAt, navigation }: {
  item: Item; busy: boolean; back: () => void; patch: (value: Triage) => void;
  fetchFullContent: (browserOnly: boolean) => void;
  tags: () => void; refetch: () => void; paste: () => void; movedFocus: boolean;
  ai: ArticleAi;
  prefs: Preferences; changePreferences: (next: Partial<Preferences>) => void;
  sourceName?: string;
  createdAt?: string;
  navigation: { position?: number; total: number; previous?: () => void; next?: () => void };
}) {
  const [settings, setSettings] = useState(false);
  const [showAi, setShowAi] = useState(false);
  const articleUrl = webUrl(item.url);
  const [selection, setSelection] = useState<boolean>();
  const [brokenImages, setBrokenImages] = useState(false);
  const recoveryRequested = useRef(false);
  const showFull = selection ?? item.fullContentStatus === 'ready';
  const canFetch = item.kind === 'rss' && articleUrl && !articleUrl.username && !articleUrl.password;
  const full = canFetch && showFull ? item.fullContentStatus : null;
  const fetchingFull = full === 'pending' || (canFetch && selection === undefined && brokenImages && item.fullContentStatus === 'pending');
  const cached = full === 'blocked' && !!(item.fullHtml || item.fullMarkdown);
  const displayed: Item = full ? { ...item, status: cached ? 'ready' : full, html: item.fullHtml ?? '', markdown: item.fullMarkdown ?? '' } : item;
  const book = isBook(item.kind);
  const webArticle = !book && item.kind !== 'email' && item.kind !== 'rss';
  const date = createdAt ? new Date(createdAt) : undefined;
  const mark = item.isRead ? 'Mark unread' : 'Mark read';
  const markRead = () => patch({ isRead: !item.isRead });
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (movedFocus) heading.current?.focus({ preventScroll: true }); }, [movedFocus]);
  useEffect(() => {
    if (!canFetch || !movedFocus || !brokenImages || busy || selection !== undefined || recoveryRequested.current ||
        item.fullContentStatus === 'ready' || item.fullContentStatus === 'pending') return;
    recoveryRequested.current = true;
    fetchFullContent(false);
  }, [canFetch, movedFocus, brokenImages, busy, selection, item.fullContentStatus, fetchFullContent]);
  return <main className="reader" aria-label="Reader">
    <header className="reader-toolbar">
      <div className="reader-navigation">
        <button className="icon-button mobile-only" aria-label="Back to list" onClick={back}><Icon name="left" size="small" /></button>
        <button className="icon-button reader-step" aria-label="Previous item" title="Previous item (K)" disabled={!navigation.previous} onClick={navigation.previous}><Icon name="up" size="small" /></button>
        <button className="icon-button reader-step" aria-label="Next item" title="Next item (J)" disabled={!navigation.next} onClick={navigation.next}><Icon name="down" size="small" /></button>
        {navigation.position !== undefined && <span className="reader-position" aria-label={navigation.position + ' of ' + navigation.total}>{navigation.position} / {navigation.total}</span>}
      </div>
      <div className="reader-actions">
        {item.location !== 'later' && <button className="tool" onClick={() => patch({ location: 'later' })} disabled={busy} title="Move to Later (L)"><Icon name="later" size="small" /><span>Later</span></button>}
        {item.location !== 'archive' && <button className="tool" onClick={() => patch({ location: 'archive' })} disabled={busy} title="Archive (E)"><Icon name="archive" size="small" /><span>Archive</span></button>}
        {!book && articleUrl && <a className="tool" href={articleUrl.href} target="_blank" rel="noopener noreferrer" title="Open original"><Icon name="external" size="small" /><span>Original</span></a>}
        <button className="icon-button reader-mark" onClick={markRead} disabled={busy} title={mark} aria-label={mark}><Icon name={item.isRead ? 'unread' : 'read'} size="small" /></button>
        <button className="icon-button reader-tags" onClick={tags} disabled={busy} title="Tags" aria-label="Tags"><Icon name="tag" size="small" /></button>
        <button className="type-button" aria-label="Reading settings" aria-expanded={settings} aria-controls={settings ? 'reading-settings' : undefined} onClick={() => setSettings(!settings)}>Aa</button>
        <details className={item.location === 'inbox' ? 'reader-more mobile-only' : 'reader-more'}>
          <summary className="icon-button" aria-label="More reading actions" title="More reading actions"><Icon name="more" size="small" /></summary>
          <div className="reader-more-actions">
            {item.location !== 'inbox' && <button className="nav-item" onClick={() => patch({ location: 'inbox' })} disabled={busy}><Icon name="inbox" size="small" />Inbox</button>}
            <button className="nav-item mobile-only" disabled={!navigation.previous} onClick={navigation.previous}><Icon name="up" size="small" />Previous item</button>
            <button className="nav-item mobile-only" disabled={!navigation.next} onClick={navigation.next}><Icon name="down" size="small" />Next item</button>
            <button className="nav-item mobile-only" onClick={markRead} disabled={busy}><Icon name={item.isRead ? 'unread' : 'read'} size="small" />{mark}</button>
            {!ai && <button className="nav-item mobile-only" onClick={tags} disabled={busy}><Icon name="tag" size="small" />Tags</button>}
          </div>
        </details>
      </div>
      {ai && <div className="ai-tools">
        <button className="icon-button mobile-only" onClick={tags} disabled={busy} title="Tags" aria-label="Tags"><Icon name="tag" size="small" /></button>
        <button className="tool ai-toggle" disabled={!!ai.pending} aria-expanded={ai.summaryVisible} onClick={() => {
          if (ai.summary) ai.setCollapsed(ai.summaryVisible);
          else void ai.generate('summary');
        }}>Summarize</button>
        <button className="tool ai-toggle" aria-label="Ask AI" aria-expanded={showAi} aria-controls={showAi ? 'reader-ai' : undefined} onClick={() => setShowAi(!showAi)}>Ask AI</button>
      </div>}
    </header>
    {settings && <div className="reading-settings" id="reading-settings">
      <ThemeSelect value={prefs.theme} change={(theme) => changePreferences({ theme })} />
      {item.kind !== 'pdf' && <>
        <label>Line width<select value={prefs.width} onChange={(event) => changePreferences({ width: event.target.value as Preferences['width'] })}>{widths.map((width) => <option key={width}>{width}</option>)}</select></label>
        <label>Text size <output>{prefs.size}px</output><input type="range" min="15" max="27" value={prefs.size} onChange={(event) => changePreferences({ size: event.target.valueAsNumber })} /></label>
      </>}
    </div>}
    {ai && showAi && <AskPanel ai={ai} />}
    {book ? <BookReader id={item.id} heading={heading} movedFocus={movedFocus} status={item.status} tags={item.tags} {...prefs} /> : <ReadingContent
      key={item.id + item.status} item={displayed} width={prefs.width} size={prefs.size}
      onImageError={canFetch && !full && !brokenImages ? () => setBrokenImages(true) : undefined}>
      <div className="article-metadata">
        <div className="article-actions">
          <span className="article-source"><Icon name={item.kind === 'rss' ? 'feed' : item.kind === 'email' ? 'mail' : 'external'} size="small" />{sourceName || itemLabel(item)}</span>
          {canFetch && <button className={full ? 'button primary' : 'button'} aria-pressed={!!full} disabled={busy && !item.fullContentStatus} onClick={() => {
            if (!item.fullContentStatus) fetchFullContent(false);
            setSelection(!full);
          }}>Full Content</button>}
          {(full === 'ready' || full === 'blocked') && <button className="quiet-button" onClick={() => fetchFullContent(true)} disabled={busy}>Re-fetch with browser</button>}
          {item.status === 'ready' && webArticle && <button className="quiet-button" onClick={refetch} disabled={busy}>Re-fetch with browser</button>}
        </div>
        <h1 ref={heading} tabIndex={-1}>{item.title || itemLabel(item)}</h1>
        {date && Number.isFinite(date.getTime()) && <time className="article-date" dateTime={createdAt}>{date.toLocaleDateString(undefined, { dateStyle: 'long' })}</time>}
        {item.tags.length > 0 && <ul className="chips" aria-label="Article tags">{item.tags.map((tag) => <li key={tag}>{tag}</li>)}</ul>}
      </div>
      {ai && <Summary ai={ai} />}
      {fetchingFull && <p className="reader-state" role="status"><span className="spinner" /> Fetching full content...</p>}
      {full === 'blocked' && <p className="reader-state" role="status">Full content could not be fetched. {cached ? 'Showing the last saved copy.' : 'Turn off Full Content to read the feed or try the browser.'}</p>}
      {item.status === 'pending' && <p className="reader-state" role="status"><span className="spinner" /> Fetching this article...</p>}
      {item.status === 'blocked' && <section className="reader-state"><h2>Article could not be fetched</h2>{webArticle && <><p>Try the browser fetch or paste the article text.</p><div className="actions"><button className="button primary" onClick={refetch} disabled={busy}>Re-fetch with browser</button><button className="button" onClick={paste} disabled={busy}>Paste article text</button></div></>}</section>}
    </ReadingContent>}
  </main>;
}

const pendingProgress = new Map<string, number>();

function ReadingContent({ item, size, width, onImageError, children }: {
  item: Item; size: number; width: Preferences['width']; onImageError?: () => void; children: React.ReactNode;
}) {
  const initialProgress = useRef(pendingProgress.get(item.id) ?? item.progress);
  const [progress, setProgress] = useState(initialProgress.current);
  const [error, setError] = useState('');
  const scroller = useRef<HTMLDivElement>(null);
  const lastSaved = useRef(initialProgress.current);
  const queued = useRef(initialProgress.current);
  const timer = useRef<number>(undefined);
  const saving = useRef(false);
  const mounted = useRef(true);
  const markup = useMemo(() => ({ __html: item.html ? cleanArticle(item.html, item.kind) : '' }), [item.html, item.kind]);
  const ready = item.status === 'ready';

  useLayoutEffect(() => {
    const element = scroller.current;
    if (element) element.scrollTop = initialProgress.current * (element.scrollHeight - element.clientHeight);
  }, []);

  useEffect(() => {
    mounted.current = true;
    const flush = () => { void persist(); };
    const onVisibility = () => { if (document.visibilityState === 'hidden') flush(); };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      mounted.current = false;
      document.removeEventListener('visibilitychange', onVisibility);
      flush();
    };
  }, []);

  async function persist() {
    window.clearTimeout(timer.current);
    if (saving.current || lastSaved.current === queued.current) return;
    const value = queued.current;
    saving.current = true;
    try {
      await write(itemPath(item.id) + '?fields=summary', 'PATCH', { progress: value }, true);
      lastSaved.current = value;
      if (pendingProgress.get(item.id) === value) pendingProgress.delete(item.id);
      if (mounted.current) setError('');
    } catch {
      if (mounted.current) setError('Reading progress could not be saved.');
    } finally {
      saving.current = false;
      if (queued.current !== value) void persist();
    }
  }

  function scroll(event: UIEvent<HTMLDivElement>) {
    if (!ready) return;
    const element = event.currentTarget;
    const height = element.scrollHeight - element.clientHeight;
    if (height < 1) return;
    const next = Math.round(Math.max(0, Math.min(1, element.scrollTop / height)) * 1000) / 1000;
    pendingProgress.set(item.id, next);
    queued.current = next;
    setProgress(next);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => { void persist(); }, 450);
  }

  return <>
    {ready && <progress className="reading-progress" aria-label="Reading progress" value={progress} max={1} />}
    {error && <div className="progress-error"><ErrorMessage message={error} /><button className="quiet-button" onClick={() => { void persist(); }}>Retry</button></div>}
    <div className="reading-scroll" ref={scroller} onScroll={scroll} tabIndex={0} aria-label="Article content">
      <article className={'article width-' + width.toLowerCase()}>
        {children}
        {ready && (markup.__html ? <div className={item.kind === 'email' ? 'article-body newsletter' : 'article-body'} style={{ fontSize: size }} onErrorCapture={(event) => {
          const image = event.target;
          if (!(image instanceof HTMLImageElement)) return;
          if (image.referrerPolicy === 'strict-origin') {
            image.referrerPolicy = 'no-referrer';
            image.setAttribute('src', image.src);
            return;
          }
          onImageError?.();
        }} dangerouslySetInnerHTML={markup} /> : item.markdown ? <div className="article-body plain" style={{ fontSize: size }}>{item.markdown}</div> : <p className="reader-state">This article has no readable text.</p>)}
      </article>
    </div>
  </>;
}
