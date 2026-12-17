import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError, itemPath, source, webUrl, write, type Item, type Location, type Triage } from './api';
import { Reader } from './reader';
import { Brand, ErrorMessage, FormDialog, Icon } from './ui';

const sections = [
  { id: 'inbox', name: 'Inbox', empty: 'Articles you save will appear here.' },
  { id: 'later', name: 'Later', empty: 'Move articles here to come back to them.' },
  { id: 'archive', name: 'Archive', empty: 'Archived articles will appear here.' },
  { id: 'feed', name: 'Feed', empty: 'New items from your feeds will appear here.' },
] as const;

type Filter = { location?: Location; tag?: string };
type Panel = 'nav' | 'list' | 'reader';
type Dialog = 'save' | 'paste' | 'tags';
type Result<T> = { data: T } | { error: string };

function useResource<T>(path: string | null, version: number, refresh: boolean, onUnauthorized: () => void) {
  const [result, setResult] = useState<{ path: string; value: Result<T> }>();
  const auth = useRef(onUnauthorized);
  auth.current = onUnauthorized;
  useEffect(() => {
    if (path === null) return;
    const controller = new AbortController();
    let timer: number;
    async function load() {
      try {
        const data = await api<T>(path!, { signal: controller.signal });
        if (!controller.signal.aborted) setResult({ path: path!, value: { data } });
      } catch (cause) {
        if (controller.signal.aborted) return;
        if (cause instanceof ApiError && cause.status === 401) auth.current();
        else setResult((previous) => previous?.path === path && 'data' in previous.value && refresh
          ? previous : { path: path!, value: { error: (cause as Error).message } });
      } finally {
        if (refresh && !controller.signal.aborted) timer = window.setTimeout(load, 2200);
      }
    }
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [path, version, refresh]);
  return result?.path === path ? result?.value : undefined;
}

function data<T>(result: Result<T> | undefined) {
  return result && 'data' in result ? result.data : undefined;
}

export function Workspace({ email, ended }: { email: string; ended: () => void }) {
  const [filter, setFilter] = useState<Filter>({ location: 'inbox' });
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [composition, setComposition] = useState(false);
  const [panel, setPanel] = useState<Panel>('list');
  const [id, setId] = useState<string>();
  const [dialog, setDialog] = useState<Dialog>();
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [shortcuts, setShortcuts] = useState(true);
  const [pendingPoll, setPendingPoll] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const navHeading = useRef<HTMLDivElement>(null);
  const itemsPath = '/items?' + new URLSearchParams(query ? { q: query } : filter.tag ? { tag: filter.tag } : filter.location ? { location: filter.location } : {});
  const list = useResource<Item[]>(itemsPath, version, pendingPoll, ended);
  const detail = useResource<Item>(id ? itemPath(id) : null, version, pendingPoll, ended);
  const tagList = useResource<string[]>('/tags', version, false, ended);
  const items = data(list);
  const item = data(detail);
  const section = sections.find(({ id }) => id === filter.location);
  const title = query ? 'Search results' : filter.tag || section?.name || 'Library';

  useEffect(() => {
    if (composition) return;
    const timer = window.setTimeout(() => setQuery(search.trim()), 240);
    return () => window.clearTimeout(timer);
  }, [composition, search]);

  useEffect(() => { setPendingPoll(item?.status === 'pending' || !!items?.some((entry) => entry.status === 'pending')); }, [item, items]);

  function refresh() { setVersion((value) => value + 1); }

  function showList() {
    setPanel('list');
    requestAnimationFrame(() => listHeading.current?.focus());
  }

  function browse(next: Filter) {
    setFilter(next);
    setSearch('');
    setQuery('');
    setId(undefined);
    showList();
  }

  function open(next: string) {
    setId(next);
    setPanel('reader');
    setError('');
  }

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await action();
      refresh();
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) ended();
      else setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function patch(value: Triage) {
    if (!item) return;
    void run(async () => {
      await write(itemPath(item.id), 'PATCH', value);
      if (value.location) {
        const destination = sections.find(({ id }) => id === value.location)?.name;
        setNotice('Moved to ' + destination + '.');
        if (!query && filter.location && value.location !== filter.location) {
          const index = items?.findIndex(({ id }) => id === item.id) ?? -1;
          const next = index < 0 ? undefined : items?.[index + 1] ?? items?.[index - 1];
          setId(next?.id);
          if (!next) showList();
        }
      } else {
        setNotice(value.isRead ? 'Marked as read.' : 'Marked as unread.');
      }
    });
  }

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target;
      if (!shortcuts || dialog || event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey ||
        (target instanceof HTMLElement && (target.isContentEditable || !!target.closest('input, textarea, select')))) return;
      if (event.key === '/') {
        event.preventDefault();
        setPanel('list');
        requestAnimationFrame(() => searchRef.current?.focus());
      }
      if (event.key === 'j' || event.key === 'k') {
        const index = items?.findIndex((entry) => entry.id === id) ?? -1;
        const next = items?.[index < 0 ? 0 : index + (event.key === 'j' ? 1 : -1)];
        if (next) { event.preventDefault(); open(next.id); }
      }
      if (item && panel === 'reader' && (event.key === 'e' || event.key === 'l')) {
        const location = event.key === 'e' ? 'archive' : 'later';
        if (location !== item.location) { event.preventDefault(); patch({ location }); }
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = String(new FormData(event.currentTarget).get('value') ?? '').trim();
    void run(async () => {
      if (dialog === 'save') {
        if (!webUrl(value)) throw new Error('Enter a link beginning with https:// or http://.');
        const saved = await write<{ id: string }>('/items', 'POST', { url: value });
        setFilter({ location: 'inbox' });
        setSearch('');
        setQuery('');
        open(saved.id);
        setNotice('Link saved.');
      } else if (item && dialog === 'paste') {
        if (!value) throw new Error('Enter the article text.');
        await write(itemPath(item.id) + '/paste', 'POST', { text: value });
        setNotice('Article text saved.');
      } else if (item && dialog === 'tags') {
        const tags = [...new Set(value.split(',').map((tag) => tag.trim()).filter(Boolean))];
        await write(itemPath(item.id), 'PATCH', { tags });
        setNotice('Tags updated.');
      }
      setDialog(undefined);
    });
  }

  function showDialog(next: Dialog) { setError(''); setDialog(next); }
  const shown = { save: 'Save a link', paste: 'Paste article text', tags: 'Edit tags' };

  return <div className="workspace" data-panel={panel}>
    <aside className="sidebar" aria-label="Library navigation">
      <div ref={navHeading} tabIndex={-1} className="sidebar-heading"><Brand /><button className="icon-button mobile-only" aria-label="Back to list" onClick={showList}><Icon name="close" /></button></div>
      <button className="button primary save" onClick={() => showDialog('save')}><Icon name="plus" />Save a link</button>
      <nav>
        <h2 className="eyebrow">Library</h2>
        {sections.slice(0, 3).map(({ id, name }) => <button key={id} className="nav-item" aria-current={!query && filter.location === id ? 'page' : undefined} onClick={() => browse({ location: id })}><Icon name={id} />{name}</button>)}
        <h2 className="eyebrow">Sources</h2>
        <button className="nav-item" aria-current={!query && filter.location === 'feed' ? 'page' : undefined} onClick={() => browse({ location: 'feed' })}><Icon name="feed" />Feed</button>
        <h2 className="eyebrow">Tags</h2>
        {data(tagList)?.map((tag) => <button key={tag} className="nav-item" aria-current={!query && filter.tag === tag ? 'page' : undefined} onClick={() => browse({ tag })}><Icon name="tag" /><span>{tag}</span></button>)}
        {data(tagList)?.length === 0 && <p className="no-tags">No tags yet</p>}
        {tagList && 'error' in tagList && <button className="nav-item" onClick={refresh}>Retry loading tags</button>}
      </nav>
      <div className="sidebar-footer">
        <details><summary>Keyboard shortcuts</summary><p><kbd>J</kbd> Next <kbd>K</kbd> Previous<br /><kbd>E</kbd> Archive <kbd>L</kbd> Later<br /><kbd>/</kbd> Search</p><label className="checkbox"><input type="checkbox" checked={shortcuts} onChange={(event) => setShortcuts(event.target.checked)} /> Enable shortcuts</label></details>
        <div className="account"><span title={email}>{email}</span><button className="icon-button" title="Sign out" aria-label="Sign out" disabled={busy} onClick={() => void run(async () => { await write('/auth/logout', 'POST'); ended(); })}><Icon name="logout" /></button></div>
      </div>
    </aside>
    <section className="item-list" aria-label="Article list">
      <div className="list-heading">
        <div className="list-controls">
          <button className="icon-button mobile-only" aria-label="Open navigation" onClick={() => { setPanel('nav'); requestAnimationFrame(() => navHeading.current?.focus()); }}><Icon name="menu" /></button>
          <label className="search"><Icon name="search" /><input ref={searchRef} type="search" value={search} maxLength={400} aria-label="Search all articles" placeholder="Search all articles" onChange={(event) => setSearch(event.target.value)} onCompositionStart={() => setComposition(true)} onCompositionEnd={() => setComposition(false)} /><kbd aria-hidden="true">/</kbd></label>
          <button className="icon-button mobile-only" aria-label="Save a link" onClick={() => showDialog('save')}><Icon name="plus" /></button>
        </div>
        <div className="list-title"><h1 ref={listHeading} tabIndex={-1}>{title}</h1>{items && <span>{items.length} {items.length === 1 ? 'article' : 'articles'}</span>}</div>
      </div>
      {!list && <p className="list-state" role="status">Loading articles...</p>}
      {list && 'error' in list && <div className="list-state"><ErrorMessage message={list.error} /><button className="button" onClick={refresh}>Try again</button></div>}
      {items?.length === 0 && <div className="list-state empty-list"><Icon name={query ? 'search' : section?.id || 'tag'} size={23} /><h2>{query ? 'No matching articles' : 'No articles here'}</h2><p>{query ? 'Try a different search term.' : section?.empty || 'Articles with this tag will appear here.'}</p></div>}
      {!!items?.length && <ul className="rows">
        {items.map((entry) => <li key={entry.id}>
          <button className="item-row" aria-current={id === entry.id ? 'true' : undefined} onClick={() => open(entry.id)}>
            <span className="row-meta"><span>{source(entry.url)}</span>{!entry.isRead && <span className="unread-dot"><span className="sr-only">Unread</span></span>}</span>
            <strong>{entry.title || source(entry.url)}</strong>
            {(entry.tags.length > 0 || entry.status !== 'ready') && <span className="row-footer">{entry.status !== 'ready' && <span className="status-label">{entry.status === 'pending' ? 'Fetching' : 'Fetch blocked'}</span>}{entry.tags.map((tag) => <span className="chip" key={tag}>{tag}</span>)}</span>}
          </button>
        </li>)}
      </ul>}
    </section>
    {item ? <Reader key={item.id} item={item} busy={busy} back={showList} patch={patch} tags={() => showDialog('tags')} paste={() => showDialog('paste')} movedFocus={panel === 'reader'} refetch={() => void run(async () => { await write(itemPath(item.id) + '/refetch', 'POST'); setNotice('Browser fetch requested.'); })} /> : <main className="reader placeholder" aria-label="Reader">
      {id && <button className="icon-button mobile-only reader-back" aria-label="Back to list" onClick={showList}><Icon name="left" /></button>}
      {detail && 'error' in detail ? <div><ErrorMessage message={detail.error} /><button className="button" onClick={refresh}>Try again</button></div> : id ? <p role="status">Opening article...</p> : <div className="reader-empty"><div className="book-ornament"><Icon name="book" size={32} /></div><h2>Choose an article to read</h2><p>Open one from your list or save a link.</p><button className="button" onClick={() => showDialog('save')}><Icon name="plus" /> Save a link</button></div>}
    </main>}
    <div className={notice || (error && !dialog) ? 'notice' : 'sr-only'}>
      <span role="status">{notice}</span>
      {!dialog && <ErrorMessage message={error} />}
      {(notice || (error && !dialog)) && <button className="icon-button" aria-label="Dismiss message" onClick={() => { setNotice(''); setError(''); }}><Icon name="close" size={16} /></button>}
    </div>
    {dialog && <FormDialog title={shown[dialog]} close={() => { setDialog(undefined); setError(''); }} busy={busy} submit={submit} action={dialog === 'save' ? 'Save link' : dialog === 'paste' ? 'Save text' : 'Save tags'}>
      {dialog === 'save' && <label>Article URL<input name="value" type="url" maxLength={8192} placeholder="https://example.org/article" required autoFocus /></label>}
      {dialog === 'paste' && <label>Article text<textarea name="value" rows={8} maxLength={200000} required autoFocus /></label>}
      {dialog === 'tags' && <label>Tags (comma separated)<input name="value" defaultValue={item?.tags.join(', ')} autoFocus /></label>}
      <ErrorMessage message={error} />
    </FormDialog>}
  </div>;
}
