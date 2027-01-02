import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type FormEvent, type MouseEvent } from 'react';
import { api, ApiError, isBook, itemLabel, itemPath, webUrl, write, type EmailAlias, type Item, type ItemMetadata, type Location, type Source, type Triage } from './api';
import { Reader } from './reader';
import { readPreferences, savePreferences, type Preferences } from './reading-preferences';
import { aliasPath, sourceName, useSourceLibrary } from './source-library';
import { AddSourceDialog, SourceActions, SourceConfirmDialog, SourcesPage, type SourceConfirmation } from './sources';
import { TagEditor, useArticleAi } from './ai-panel';
import { SettingsDialog, loadAiConfig, type AiConfig } from './settings-dialog';
import { Brand, ErrorMessage, FormDialog, Icon } from './ui';

const sections = [
  { id: 'inbox', name: 'Inbox', empty: 'Saved articles and books will appear here.' },
  { id: 'later', name: 'Later', empty: 'Move items here to come back to them.' },
  { id: 'archive', name: 'Archive', empty: 'Archived items will appear here.' },
  { id: 'feed', name: 'Feed', empty: 'New items from your feeds will appear here.' },
] as const;

type Filter = { location?: Location; tag?: string; sourceId?: string };
type MarkAllReadScope = { location: 'feed' } | { sourceId: string };
type Panel = 'list' | 'reader';
type ReadFilter = 'all' | 'unread';
type ItemDialog = 'save' | 'paste' | 'tags';
type Dialog = ItemDialog | 'add-source' | 'book' | 'settings' | SourceConfirmation;
type Result<T> = { data: T } | { error: string };
const sorts = { newest: 'Newest first', oldest: 'Oldest first', title: 'Title A-Z' } as const;
type ItemSort = keyof typeof sorts;
const sortKey = 'snatch:item-sort';

function readSort(): ItemSort {
  try {
    const saved = localStorage.getItem(sortKey);
    if (saved === 'newest' || saved === 'oldest' || saved === 'title') return saved;
  } catch { /* Storage can be unavailable. */ }
  return 'newest';
}

const pageSize = 50;
const singlePaneQuery = '(width < 840px)';
const drawerQuery = '(width < 1200px)';
const sourceGroups = [
  { kind: 'rss', name: 'RSS', icon: 'feed' },
  { kind: 'email', name: 'Newsletters', icon: 'mail' },
] as const;

function datedRows(items: ItemMetadata[], group: boolean) {
  const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
  const timeFormat = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1, 12);
  let lastDay: string | undefined;
  return items.map((entry) => {
    const timestamp = entry.publishedAt ?? entry.createdAt;
    const value = timestamp ? new Date(timestamp) : undefined;
    const date = value && Number.isFinite(value.getTime()) ? value : undefined;
    const day = date?.toDateString();
    const heading = group && date && day !== lastDay
      ? day === today.toDateString() ? 'Today' : day === yesterday.toDateString() ? 'Yesterday' : dateFormat.format(date)
      : undefined;
    lastDay = day;
    return { entry, heading, time: date && timeFormat.format(date) };
  });
}

function mergeInboxRows(previous: ItemMetadata[], incoming: ItemMetadata[], sort: ItemSort) {
  const rows = new Map(previous.filter((row) => row.isRead).map((row) => [row.id, row]));
  for (const row of incoming) rows.set(row.id, row);
  const merged = [...rows.values()];
  const key = (row: ItemMetadata) => sort === 'title' ? row.title.toLowerCase().replaceAll('ς', 'σ') : row.publishedAt ?? row.createdAt;
  const direction = sort === 'newest' ? -1 : 1;
  merged.sort((a, b) => {
    const left = key(a);
    const right = key(b);
    if (left === undefined) return right === undefined ? 0 : 1;
    if (right === undefined) return -1;
    if (left === right) return a.id < b.id ? -direction : direction;
    return left < right ? -direction : direction;
  });
  return merged.slice(0, pageSize + 1);
}

function useResource<T>(path: string | null, version: number, interval: number, onUnauthorized: () => void,
  scope?: object, merge?: (previous: T, incoming: T) => T) {
  const [result, setResult] = useState<{ path: string; scope?: object; value: Result<T> }>();
  const modifiedPath = useRef<string | null>(null);
  const auth = useRef(onUnauthorized);
  auth.current = onUnauthorized;
  useEffect(() => {
    if (path === null) return;
    const controller = new AbortController();
    let timer: number | undefined;
    let loading = false;
    function schedule() {
      window.clearTimeout(timer);
      if (interval && document.visibilityState === 'visible' && !controller.signal.aborted) timer = window.setTimeout(load, interval);
    }
    async function load() {
      if (loading) return;
      loading = true;
      modifiedPath.current = null;
      try {
        const data = await api<T>(path!, { signal: controller.signal });
        if (!controller.signal.aborted && modifiedPath.current !== path) {
          setResult((previous) => ({ path: path!, scope, value: {
            data: merge && previous?.path === path && previous.scope === scope && 'data' in previous.value
              ? merge(previous.value.data, data) : data,
          } }));
        }
      } catch (cause) {
        if (controller.signal.aborted) return;
        if (cause instanceof ApiError && cause.status === 401) auth.current();
        else setResult((previous) => previous?.path === path && previous.scope === scope && 'data' in previous.value && (interval || merge)
          ? previous : { path: path!, scope, value: { error: (cause as Error).message } });
      } finally {
        loading = false;
        schedule();
      }
    }
    function onVisibility() {
      if (document.visibilityState === 'visible') void load();
      else window.clearTimeout(timer);
    }
    if (interval) document.addEventListener('visibilitychange', onVisibility);
    void load();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [path, version, interval, scope, merge]);
  const update = useCallback((change: (value: T) => T, initial?: T) => {
    modifiedPath.current = path;
    setResult((current) => {
      if (path === null) return current;
      if (current?.path === path && current.scope === scope && 'data' in current.value)
        return { path, scope, value: { data: change(current.value.data) } };
      return initial === undefined ? current : { path, scope, value: { data: change(initial) } };
    });
  }, [path, scope]);
  return [result?.path === path && result.scope === scope ? result.value : undefined, update] as const;
}

function data<T>(result: Result<T> | undefined) {
  return result && 'data' in result ? result.data : undefined;
}

export function Workspace({ email, ended }: { email: string; ended: () => void }) {
  const [filter, setFilter] = useState<Filter>({ location: 'inbox' });
  const [sort, setSort] = useState(readSort);
  const [readFilter, setReadFilter] = useState<ReadFilter>('all');
  const [prefs, setPrefs] = useState(readPreferences);
  const themeClass = 'theme-' + prefs.theme.toLowerCase().replaceAll(' ', '-');
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.classList.add(themeClass);
    return () => root.classList.remove(themeClass);
  }, [themeClass]);
  const [search, setSearch] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [composition, setComposition] = useState(false);
  const [panel, setPanel] = useState<Panel>('list');
  const [id, setId] = useState<string>();
  const [dialog, setDialog] = useState<Dialog>();
  const [managing, setManaging] = useState(false);
  const [renameId, setRenameId] = useState<string>();
  const [sourcesPageKey, setSourcesPageKey] = useState(0);
  const [aliasVersion, setAliasVersion] = useState(0);
  const [detailVersion, setDetailVersion] = useState(0);
  const [version, setVersion] = useState(0);
  const [tagsVersion, setTagsVersion] = useState(0);
  const [listVersion, setListVersion] = useState(0);
  const [pageOffsets, setPageOffsets] = useState<number[]>([0]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [noticeSourceId, setNoticeSourceId] = useState<string>();
  const [shortcuts, setShortcuts] = useState(true);
  const [pendingPoll, setPendingPoll] = useState(false);
  const [singlePane, setSinglePane] = useState(() => window.matchMedia(singlePaneQuery).matches);
  const [drawerLayout, setDrawerLayout] = useState(() => window.matchMedia(drawerQuery).matches);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [file, setFile] = useState<File>();
  const [dragging, setDragging] = useState(false);
  const readOnOpen = useRef({ id: undefined as string | undefined, handled: false });
  const dragDepth = useRef(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const searchToggle = useRef<HTMLButtonElement>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const navToggle = useRef<HTMLButtonElement>(null);
  const navClose = useRef<HTMLButtonElement>(null);
  const manageButton = useRef<HTMLButtonElement>(null);
  const sourcesNavToggle = useRef<HTMLButtonElement>(null);
  const contextButtons = useRef(new Map<string, HTMLButtonElement>());
  const previousFocus = useRef<HTMLElement | null>(null);
  const offset = pageOffsets[pageOffsets.length - 1];
  const inbox = !query && !filter.tag && !filter.sourceId && filter.location === 'inbox';
  const listScope = useMemo(() => ({}), [filter, sort, query, version, pageOffsets]);
  const mergeRows = useCallback((previous: ItemMetadata[], incoming: ItemMetadata[]) =>
    mergeInboxRows(previous, incoming, sort), [sort]);
  const params = new URLSearchParams();
  if (query) params.set('q', query);
  else if (filter.tag) params.set('tag', filter.tag);
  else if (filter.location) params.set('location', filter.location);
  if (filter.sourceId) params.set('sourceId', filter.sourceId);
  if (!query) params.set('sort', sort);
  useEffect(() => setPageOffsets((pages) => pages.length > 1 ? [0] : pages), [filter, sort, query]);
  params.set('fields', 'summary');
  params.set('limit', String(pageSize + 1));
  params.set('offset', String(offset));
  const itemsPath = '/items?' + params;
  const [list, updateList] = useResource<ItemMetadata[]>(itemsPath, version + listVersion,
    !singlePane || panel === 'list' ? pendingPoll ? 2200 : 5000 : 0, ended, inbox ? listScope : undefined, inbox ? mergeRows : undefined);
  const [detail, updateDetail] = useResource<Item>(id ? itemPath(id) : null, version + detailVersion, pendingPoll ? 2200 : 0, ended);
  const [tagList] = useResource<string[]>('/tags', version + tagsVersion, 0, ended);
  const { sources: savedSources, visibleSources: sources, loading: sourcesLoading, error: sourceError, changes: sourceChanges, reload: reloadSources, updateSources } = useSourceLibrary(ended);
  const [aliasResource, updateAlias] = useResource<EmailAlias>(aliasPath, aliasVersion, 0, ended);
  const alias = data(aliasResource);
  const aliasError = aliasResource && 'error' in aliasResource ? aliasResource.error : undefined;
  const items = data(list)?.slice(0, pageSize);
  const unreadCount = items?.filter((entry) => !entry.isRead).length ?? 0;
  const isVisible = (entry: ItemMetadata) => readFilter === 'all' || !entry.isRead;
  const visibleItems = items?.filter(isVisible);
  const selectedIndex = visibleItems?.findIndex((entry) => entry.id === id) ?? -1;
  const itemIndex = items?.findIndex((entry) => entry.id === id) ?? -1;
  const previous = itemIndex >= 0 ? items?.slice(0, itemIndex).reverse().find(isVisible) : undefined;
  const next = itemIndex >= 0 ? items?.slice(itemIndex + 1).find(isVisible) : undefined;
  const item = data(detail);
  const [config, setConfig] = useState<AiConfig>();
  useEffect(() => {
    if (config) return;
    const controller = new AbortController();
    let timer: number | undefined;
    async function load(retries = 0) {
      try {
        const value = await loadAiConfig(controller.signal);
        if (!controller.signal.aborted) setConfig((current) => current ?? value);
      } catch (cause) {
        if (controller.signal.aborted) return;
        if (cause instanceof ApiError && cause.status === 401) ended();
        else if (retries < 3 && (cause instanceof TypeError || (cause instanceof ApiError && cause.status >= 500))) {
          timer = window.setTimeout(() => void load(retries + 1), 1000 * 2 ** retries);
        }
      }
    }
    void load();
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [config, ended]);
  const ai = useArticleAi(config?.baseUrl && config.chatModel && item && !isBook(item.kind) && item.status === 'ready' ? item : undefined, ended);
  const section = sections.find(({ id }) => id === filter.location);
  const selectedSource = sources.find((entry) => entry.id === filter.sourceId);
  const title = query ? 'Search results' : selectedSource?.title || selectedSource?.address || filter.tag || section?.name || 'Library';
  const markAllScope: MarkAllReadScope | undefined = query || search.trim() ? undefined
    : selectedSource ? { sourceId: selectedSource.id }
      : filter.location === 'feed' ? { location: 'feed' } : undefined;

  useEffect(() => {
    if (composition) return;
    const timer = window.setTimeout(() => setQuery(search.trim()), 240);
    return () => window.clearTimeout(timer);
  }, [composition, search]);

  useEffect(() => {
    const narrow = window.matchMedia(singlePaneQuery);
    const drawer = window.matchMedia(drawerQuery);
    function changePane() { setSinglePane(narrow.matches); }
    function changeDrawer() {
      setDrawerLayout(drawer.matches);
      if (!drawer.matches) setDrawerOpen(false);
    }
    narrow.addEventListener('change', changePane);
    drawer.addEventListener('change', changeDrawer);
    return () => {
      narrow.removeEventListener('change', changePane);
      drawer.removeEventListener('change', changeDrawer);
    };
  }, []);

  useEffect(() => {
    if (drawerOpen) navClose.current?.focus();
  }, [drawerOpen]);

  useEffect(() => { setPendingPoll(item?.fullContentStatus === 'pending' || item?.status === 'pending' || !!items?.some((entry) => entry.status === 'pending')); }, [item, items]);

  const refresh = useCallback(() => setVersion((value) => value + 1), []);

  function changeSort(value: ItemSort) {
    setSort(value);
    try { localStorage.setItem(sortKey, value); } catch { /* Storage can be unavailable. */ }
  }

  function changePreferences(next: Partial<Preferences>) {
    const value = { ...prefs, ...next };
    setPrefs(value);
    savePreferences(value);
  }

  function showList() {
    setDrawerOpen(false);
    setPanel('list');
    requestAnimationFrame(() => listHeading.current?.focus());
  }

  function closeDrawer() {
    setDrawerOpen(false);
    requestAnimationFrame(() => (managing ? sourcesNavToggle : navToggle).current?.focus());
  }

  function browse(next: Filter) {
    setManaging(false);
    setFilter(next);
    setReadFilter('all');
    setSearch('');
    setQuery('');
    setSearchOpen(false);
    setId(undefined);
    showList();
  }

  function open(next: string) {
    setDrawerOpen(false);
    setSearchOpen(false);
    setId(next);
    setPanel('reader');
    setError('');
  }

  function focusSearch() {
    setDrawerOpen(false);
    setPanel('list');
    setSearchOpen(true);
    requestAnimationFrame(() => searchRef.current?.focus());
  }

  function closeSearch() {
    setSearchOpen(false);
    setSearch('');
    setQuery('');
    requestAnimationFrame(() => searchToggle.current?.focus());
  }

  function viewSources(edit?: string) {
    if (!managing && document.activeElement instanceof HTMLElement) previousFocus.current = document.activeElement;
    if (edit && managing) setSourcesPageKey((key) => key + 1);
    setManaging(true);
    setRenameId(edit);
    setDrawerOpen(false);
  }

  function renameSource(id: string) {
    if (managing && !drawerOpen) setRenameId(id);
    else viewSources(id);
  }

  function backToReading() {
    setManaging(false);
    setRenameId(undefined);
    requestAnimationFrame(() => {
      if (drawerLayout && singlePane && panel === 'reader') {
        document.querySelector<HTMLElement>('.reader h1')?.focus({ preventScroll: true });
      } else (drawerLayout ? navToggle.current : previousFocus.current ?? manageButton.current)?.focus({ preventScroll: true });
    });
  }

  function reloadAlias() { setAliasVersion((value) => value + 1); }

  function handleError(cause: unknown) {
    if (cause instanceof ApiError && cause.status === 401) ended();
    else setError((cause as Error).message);
  }

  function sourceNotice(message: string, sourceId?: string) {
    setError('');
    setNotice(message);
    setNoticeSourceId(sourceId);
  }

  async function copyAddress(address: string, message = 'Address copied.') {
    await navigator.clipboard.writeText(address);
    if (message) sourceNotice(message);
  }

  function copySourceAddress(address: string, message?: string) {
    if (drawerOpen) closeDrawer();
    void copyAddress(address, message).catch(handleError);
  }

  function sourceContext(event: MouseEvent, entry: Source) {
    if (singlePane) return;
    event.preventDefault();
    const trigger = contextButtons.current.get(entry.id);
    if (trigger?.getAttribute('aria-expanded') !== 'true') trigger?.click();
  }

  function registerSource(entry: Source) {
    updateSources((sources) => [...sources.filter(({ id }) => id !== entry.id), entry]);
  }

  function finishSubscription(sourceId: string) {
    setDrawerOpen(false);
    closeDialog();
    sourceNotice('Subscribed to RSS feed.', sourceId);
  }

  const run = useCallback(async (action: () => Promise<void>, refreshAll = true) => {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    setNoticeSourceId(undefined);
    try {
      await action();
      if (refreshAll) refresh();
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) ended();
      else setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }, [busy, ended, refresh]);

  const savePatch = useCallback(async (current: Item, value: Triage, autoRead = false) => {
    const rows = data(list);
    const retain = inbox && (autoRead || (current.isRead && value.tags !== undefined));
    const retained = retain && rows?.slice(0, pageSize).some(({ id }) => id === current.id);
    const updated = await write<ItemMetadata>(itemPath(current.id) + '?fields=summary', 'PATCH', value);
    updateDetail((loaded) => ({ ...loaded, ...updated }));
    const visible = query ? !filter.sourceId || updated.location !== 'archive'
      : filter.tag ? updated.tags.includes(filter.tag)
      : filter.sourceId ? updated.location !== 'archive'
      : filter.location === 'inbox' ? !updated.isRead && ['inbox', 'feed'].includes(updated.location)
      : updated.location === filter.location;
    if (retained && updated.isRead && ['inbox', 'feed'].includes(updated.location)) {
      updateList((loaded) => loaded.some((row) => row.id === updated.id)
        ? loaded.map((row) => row.id === updated.id ? updated : row) : mergeRows([updated], loaded));
    } else if (!rows || (visible && !rows.some((entry) => entry.id === updated.id))) {
      setListVersion((n) => n + 1);
    } else {
      updateList((rows) => visible ? rows.map((row) => row.id === updated.id ? updated : row)
        : rows.filter((row) => row.id !== updated.id));
      if (!visible && rows.length > pageSize) setListVersion((n) => n + 1);
    }
    if (value.tags && JSON.stringify(current.tags) !== JSON.stringify(updated.tags)) setTagsVersion((n) => n + 1);
  }, [filter, query, inbox, list, mergeRows, updateDetail, updateList]);

  useEffect(() => {
    if (readOnOpen.current.id !== id) readOnOpen.current = { id, handled: false };
    if (busy || !item || readOnOpen.current.handled) return;
    readOnOpen.current.handled = true;
    if ((item.kind === 'rss' || item.kind === 'email') && !item.isRead) {
      void run(() => savePatch(item, { isRead: true }, true), false);
    }
  }, [busy, id, item, run, savePatch]);

  function markAllRead(scope: MarkAllReadScope) {
    void run(async () => {
      const { updatedCount } = await write<{ updatedCount: number }>('/items/mark-all-read', 'POST', scope);
      const count = updatedCount === 1 ? '1 item' : updatedCount + ' items';
      setNotice(updatedCount === 0 ? 'No unread items.' : count + ' marked as read.');
      setListVersion((value) => value + 1);
      if (item && !item.isRead) setDetailVersion((value) => value + 1);
    }, false);
  }

  function fetchFullContent(browserOnly: boolean) {
    if (!item) return;
    void run(async () => {
      await write(itemPath(item.id) + '/full-content', 'POST', { browserOnly });
      setDetailVersion((value) => value + 1);
    }, false);
  }

  function patch(value: Triage) {
    if (!item) return;
    void run(async () => {
      await savePatch(item, value);
      if (value.location) {
        const destination = sections.find(({ id }) => id === value.location)?.name;
        setNotice('Moved to ' + destination + '.');
      } else {
        setNotice(value.tags ? 'Tags updated.' : value.isRead ? 'Marked as read.' : 'Marked as unread.');
      }
      const leavesList = filter.location === 'inbox'
        ? value.isRead === true || value.location === 'archive' || value.location === 'later'
        : value.location && value.location !== filter.location;
      if (!query && filter.location && leavesList) {
        const neighbor = next ?? previous;
        setId(neighbor?.id);
        if (!neighbor) showList();
      }
    }, false);
  }

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target;
      if (drawerOpen && !dialog && event.key === 'Escape' && !event.defaultPrevented && !event.isComposing) {
        event.preventDefault();
        closeDrawer();
        return;
      }
      if (!shortcuts || dialog || managing || event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey ||
        (target instanceof HTMLElement && (target.isContentEditable || !!target.closest('input, textarea, select')))) return;
      if (event.key === '/') {
        event.preventDefault();
        focusSearch();
      }
      if (drawerOpen) return;
      if (event.key === 'j' || event.key === 'k') {
        const neighbor = itemIndex < 0 ? visibleItems?.[0] : event.key === 'j' ? next : previous;
        if (neighbor) { event.preventDefault(); open(neighbor.id); }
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
        setReadFilter('all');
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
        await savePatch(item, { tags });
        setNotice('Tags updated.');
      }
      setDialog(undefined);
    }, dialog !== 'tags');
  }

  function submitBook(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const url = String(new FormData(event.currentTarget).get('url') ?? '').trim();
    void run(async () => {
      if (file && !/\.(pdf|epub)$/i.test(file.name)) throw new Error('Choose a PDF or EPUB file.');
      if (!file && !webUrl(url)) throw new Error('Choose a file or enter a PDF or EPUB URL.');
      const saved = file ? await api<{ id: string }>('/books/upload', {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent(file.name) }, body: file,
      }) : await write<{ id: string }>('/books/import', 'POST', { url });
      setFilter({ location: 'inbox' });
      setReadFilter('all');
      setSearch('');
      setQuery('');
      open(saved.id);
      setNotice('Book added to Inbox.');
      setDialog(undefined);
      setFile(undefined);
    });
  }

  function fileDrag(event: DragEvent<HTMLElement>) {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    if (managing) return;
    event.dataTransfer.dropEffect = busy ? 'none' : 'copy';
    if (event.type === 'dragenter' && !dialog && !busy) {
      dragDepth.current += 1;
      setDragging(true);
    } else if (event.type === 'dragleave') {
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (!dragDepth.current) setDragging(false);
    } else if (event.type === 'drop') {
      dragDepth.current = 0;
      setDragging(false);
      const dropped = event.dataTransfer.files[0];
      if (dropped && !busy && (!dialog || dialog === 'book')) {
        showDialog('book');
        setFile(dropped);
        if (event.dataTransfer.files.length > 1) setError('Add one book at a time. The first file was selected.');
      }
    }
  }

  function showDialog(next: Dialog) { setError(''); setDialog(next); if (next === 'book') setFile(undefined); }
  function closeDialog() {
    setDialog(undefined);
    setError('');
    setFile(undefined);
    if (drawerOpen) requestAnimationFrame(() => {
      if (document.activeElement === document.body) navClose.current?.focus();
    });
  }
  const shown = { save: 'Save a link', paste: 'Paste article text', tags: 'Edit tags' };
  const searchBox = <label className="search">
    <Icon name="search" size="small" />
    <input ref={searchRef} type="search" value={search} maxLength={400}
      aria-label={filter.sourceId ? 'Search this source' : 'Search your library'}
      placeholder={filter.sourceId ? 'Search this source' : 'Search library'}
      onChange={(event) => setSearch(event.target.value)}
      onCompositionStart={() => setComposition(true)} onCompositionEnd={() => setComposition(false)}
      onKeyDown={(event) => {
        if (drawerLayout && event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.preventDefault();
          closeSearch();
        }
      }} />
    {shortcuts && <kbd aria-hidden="true">/</kbd>}
  </label>;
  const sourceById = new Map(sources.map((source) => [source.id, source]));
  const sourceActions = {
    changes: sourceChanges,
    rename: renameSource,
    markRead: (sourceId: string) => { if (drawerOpen) closeDrawer(); markAllRead({ sourceId }); },
    unsubscribe: (entry: Source) => showDialog({ kind: 'unsubscribe', entry }),
    copy: copySourceAddress,
  };
  const rows = datedRows(visibleItems ?? [], !query && sort !== 'title');

  return <div className={'workspace ' + themeClass + (drawerOpen ? ' nav-open' : '')} data-panel={panel} onDragEnter={fileDrag} onDragOver={fileDrag} onDragLeave={fileDrag} onDrop={fileDrag}>
    <aside id="library-navigation" className="sidebar" aria-label="Library navigation" inert={drawerLayout && !drawerOpen}>
      <div className="sidebar-heading">
        <Brand />
        <div className="save-actions">
          <button className="icon-button" aria-label="Add a book" title="Add a book" onClick={() => showDialog('book')}><Icon name="book" size="small" /></button>
          <button className="button primary icon-button" aria-label="Save a link" title="Save a link" onClick={() => showDialog('save')}><Icon name="plus" size="small" /></button>
          <button ref={navClose} className="icon-button drawer-only" aria-label="Back to list" onClick={closeDrawer}><Icon name="close" /></button>
        </div>
      </div>
      {!drawerLayout && <div hidden={managing}>{searchBox}</div>}
      <nav>
        {sections.slice(0, 3).map(({ id, name }) => <button key={id} className="nav-item" aria-current={!managing && !query && filter.location === id ? 'page' : undefined} onClick={() => browse({ location: id })}><Icon name={id} size="small" />{name}
          {inbox && id === 'inbox' && offset === 0 && data(list)?.length === items?.length && unreadCount > 0 && <span className="nav-count" aria-hidden="true">{unreadCount}</span>}
        </button>)}
        <div className="sidebar-sources-heading"><h2 className="eyebrow">Sources</h2>
          <button className="icon-button" aria-label="Add a source" title="Add a source" onClick={() => showDialog('add-source')}><Icon name="plus" size="small" /></button>
        </div>
        <button className="nav-item" aria-current={!managing && !query && filter.location === 'feed' ? 'page' : undefined} onClick={() => browse({ location: 'feed' })}><Icon name="feed" size="small" />Feed</button>
        {sourceGroups.map(({ kind, name, icon }) => <div className="source-group-wrap" key={kind}>
          <details className="source-group" open>
            <summary className="nav-item"><Icon name="down" size="small" />{name}</summary>
            {sources.filter((entry) => entry.kind === kind).map((entry) => <div className="source-nav-row" key={entry.id} onContextMenu={(event) => sourceContext(event, entry)}>
              <button className="nav-item source-nav" aria-current={!managing && !query && filter.sourceId === entry.id ? 'page' : undefined} onClick={() => browse({ sourceId: entry.id })}><Icon name={icon} size="small" /><span>{sourceName(entry)}</span></button>
              <SourceActions entry={entry} {...sourceActions} disabled={busy} triggerRef={(element) => {
                if (element) contextButtons.current.set(entry.id, element);
                else contextButtons.current.delete(entry.id);
              }} />
            </div>)}
          </details>
          {kind === 'email' && alias?.address && <button type="button" className="icon-button sidebar-copy-address" title="Copy newsletter address" aria-label="Copy newsletter address" onClick={() => copySourceAddress(alias.address!)}><Icon name="copy" size="small" /></button>}
        </div>)}
        <button ref={manageButton} className="nav-item manage-sources" aria-current={managing ? 'page' : undefined} onClick={() => viewSources()}><Icon name="settings" size="small" />Manage sources</button>
        {sourceError && <button className="nav-item" onClick={reloadSources}>Retry loading sources</button>}
        <h2 className="eyebrow">Tags</h2>
        {data(tagList)?.map((tag) => <button key={tag} className="nav-item" aria-current={!managing && !query && filter.tag === tag ? 'page' : undefined} onClick={() => browse({ tag })}><Icon name="tag" size="small" /><span>{tag}</span></button>)}
        {data(tagList)?.length === 0 && <p className="no-tags">No tags yet</p>}
        {tagList && 'error' in tagList && <button className="nav-item" onClick={refresh}>Retry loading tags</button>}
      </nav>
      <div className="sidebar-footer">
        <div className="sidebar-footer-bar">
          <button className="nav-item" onClick={() => showDialog('settings')}><Icon name="settings" size="small" />Settings</button>
          <details className="account-menu">
            <summary className="icon-button" aria-label="Account and keyboard shortcuts" title="Account and keyboard shortcuts"><Icon name="more" /></summary>
            <div className="account-options">
              <h2>Keyboard shortcuts</h2>
              <p><kbd>J</kbd> Next <kbd>K</kbd> Previous<br /><kbd>E</kbd> Archive <kbd>L</kbd> Later<br /><kbd>/</kbd> Search</p>
              <label className="checkbox"><input type="checkbox" checked={shortcuts} onChange={(event) => setShortcuts(event.target.checked)} /> Enable shortcuts</label>
              <div className="account"><span title={email}>{email}</span><button className="icon-button" title="Sign out" aria-label="Sign out" disabled={busy} onClick={() => void run(async () => { await write('/auth/logout', 'POST'); ended(); })}><Icon name="logout" size="small" /></button></div>
            </div>
          </details>
        </div>
      </div>
    </aside>
    {drawerOpen && <div className="nav-scrim" aria-hidden="true" onClick={closeDrawer} />}
    <div className="workspace-content" hidden={managing} inert={drawerOpen || managing}>
      <section className="item-list" aria-label="Reading list">
        <div className="list-heading">
          <div className="list-controls">
            <button ref={navToggle} className="icon-button drawer-only" aria-label="Open navigation" aria-controls="library-navigation" aria-expanded={drawerOpen} onClick={() => setDrawerOpen(true)}><Icon name="menu" size="small" /></button>
            <h1 ref={listHeading} tabIndex={-1} title={title}>{title}</h1>
            {selectedSource && <SourceActions entry={selectedSource} {...sourceActions} disabled={busy} />}
            {visibleItems && <span className="list-count"><span aria-hidden="true">{inbox ? unreadCount : visibleItems.length}</span><span className="sr-only">{inbox ? unreadCount + ' unread' : visibleItems.length + ' items'}</span></span>}
            <div className="read-filter" role="group" aria-label="Filter by read status">
              <button aria-pressed={readFilter === 'all'} onClick={() => setReadFilter('all')}>All</button>
              <button aria-pressed={readFilter === 'unread'} onClick={() => setReadFilter('unread')}>Unread</button>
            </div>
            {drawerLayout && <button ref={searchToggle} className="icon-button" aria-label={searchOpen ? 'Close search' : 'Search'} aria-expanded={searchOpen} onClick={searchOpen ? closeSearch : focusSearch}><Icon name={searchOpen ? 'close' : 'search'} size="small" /></button>}
            {!query && <label className="list-sort icon-button" title="Sort items">
              <Icon name="settings" size="small" />
              <select aria-label="Sort items" value={sort} onChange={(event) => changeSort(event.target.value as ItemSort)}>
                {Object.entries(sorts).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </label>}
          </div>
          {drawerLayout && searchOpen && searchBox}
          {markAllScope && <button className="button mark-all-read" disabled={busy || !items?.some((entry) => !entry.isRead)} onClick={() => markAllRead(markAllScope)}>Mark all read</button>}
        </div>
        {!list && <p className="list-state" role="status">Loading items...</p>}
        {list && 'error' in list && <div className="list-state"><ErrorMessage message={list.error} /><button className="button" onClick={refresh}>Try again</button></div>}
        {visibleItems?.length === 0 && <div className="list-state empty-list"><Icon name={query ? 'search' : selectedSource ? 'feed' : section?.id || 'tag'} size="large" /><h2>{items?.length && readFilter === 'unread' ? 'No unread items on this page' : query ? 'No matching items' : 'No items here'}</h2><p>{items?.length && readFilter === 'unread' ? 'Choose All to see read items.' : query ? 'Try part of a title, URL, or book author name.' : selectedSource ? 'Items from this source will appear here.' : section?.empty || 'Items with this tag will appear here.'}</p></div>}
        {!!rows.length && <ul className="rows">
          {rows.map(({ entry, heading, time }) => <li key={entry.id}>
            {heading && <h2 className="date-group">{heading}</h2>}
            <button className="item-row" aria-label={entry.title || itemLabel(entry)} aria-describedby={'row-meta-' + entry.id} aria-current={id === entry.id ? 'true' : undefined} onClick={() => open(entry.id)}>
              <span className="row-meta" id={'row-meta-' + entry.id}><span className="read-dot" aria-hidden={entry.isRead}>{!entry.isRead && <span className="sr-only">Unread</span>}</span><span className="row-source">{sourceById.get(entry.sourceId ?? '')?.title || itemLabel(entry)}</span>{time && <time dateTime={entry.publishedAt ?? entry.createdAt}>{time}</time>}</span>
              <strong>{entry.title || itemLabel(entry)}</strong>
              {!!entry.preview?.trim() && <span className="row-preview">{entry.preview}</span>}
              {(entry.tags.length > 0 || (!isBook(entry.kind) && entry.status !== 'ready')) && <span className="row-footer">{!isBook(entry.kind) && entry.status !== 'ready' && <span className="status-label">{entry.status === 'pending' ? 'Fetching' : 'Fetch blocked'}</span>}{entry.tags.map((tag) => <span className="chip" key={tag}>{tag}</span>)}</span>}
            </button>
          </li>)}
        </ul>}
        {pageOffsets.length > 1 && <button className="quiet-button" onClick={() => setPageOffsets((pages) => pages.slice(0, -1))}>Previous page</button>}
        {data(list)?.length === pageSize + 1 && <button className="quiet-button" onClick={() => setPageOffsets((pages) => [...pages, offset + (inbox ? unreadCount : pageSize)])}>Next page</button>}
      </section>
      {item ? <Reader ai={ai} key={item.id} item={item} prefs={prefs} changePreferences={changePreferences} busy={busy} back={showList} patch={patch} fetchFullContent={fetchFullContent} tags={() => showDialog('tags')} paste={() => showDialog('paste')} movedFocus={panel === 'reader'}
        sourceName={sourceById.get(item.sourceId ?? '')?.title}
        createdAt={item.publishedAt ?? item.createdAt ?? items?.find((entry) => entry.id === item.id)?.createdAt}
        navigation={{ position: selectedIndex < 0 ? undefined : selectedIndex + 1, total: visibleItems?.length ?? 0, previous: previous && (() => open(previous.id)), next: next && (() => open(next.id)) }}
        refetch={() => void run(async () => { await write(itemPath(item.id) + '/refetch', 'POST'); setNotice('Browser fetch requested.'); })} /> : <main className="reader placeholder" aria-label="Reader">
        {id && <button className="icon-button mobile-only reader-back" aria-label="Back to list" onClick={showList}><Icon name="left" /></button>}
        {detail && 'error' in detail ? <div><ErrorMessage message={detail.error} /><button className="button" onClick={refresh}>Try again</button></div> : id ? <p role="status">Opening item...</p> : <div className="reader-empty"><div className="book-ornament"><Icon name="book" size="hero" /></div><h2>Choose something to read</h2><p>Open an item from your list or add something new.</p><div className="actions"><button className="button" onClick={() => showDialog('save')}>Save a link</button><button className="button" onClick={() => showDialog('book')}>Add a book</button></div></div>}
      </main>}
    </div>
    {managing && <SourcesPage key={sourcesPageKey} sources={savedSources} loading={sourcesLoading} error={sourceError} reload={reloadSources}
      renameId={renameId} finishRename={() => setRenameId(undefined)} {...sourceActions} open={(sourceId) => browse({ sourceId })}
      back={backToReading} add={() => showDialog('add-source')} openNavigation={() => setDrawerOpen(true)} navToggle={sourcesNavToggle} drawerOpen={drawerOpen}
      alias={alias} aliasError={aliasError} reloadAlias={reloadAlias} regenerate={() => showDialog({ kind: 'regenerate' })}
      notice={sourceNotice} handleError={handleError} />}
      <div className={notice || (error && !dialog) ? 'notice' : 'sr-only'} inert={drawerOpen || undefined}>
        <span role="status">{notice}</span>
        {!dialog && <ErrorMessage message={error} />}
        {noticeSourceId && <button className="button" onClick={() => { browse({ sourceId: noticeSourceId }); sourceNotice(''); }}>Open</button>}
        {(notice || (error && !dialog)) && <button className="icon-button" aria-label="Dismiss message" onClick={() => sourceNotice('')}><Icon name="close" size="small" /></button>}
      </div>
    {dragging && <div className="drop-overlay" aria-hidden="true"><div><Icon name="book" size="hero" /><strong>Drop a PDF or EPUB here</strong></div></div>}
    {dialog === 'add-source' && <AddSourceDialog alias={alias} aliasError={aliasError} reloadAlias={reloadAlias} copy={(address) => copyAddress(address, '')} register={registerSource}
      rename={(id, title) => sourceChanges.change(id, { title })} keepTitle={sourceChanges.clear} added={finishSubscription} close={closeDialog} ended={ended} />}
    {typeof dialog === 'object' && <SourceConfirmDialog target={dialog} close={closeDialog} ended={ended}
      removed={(sourceId) => {
        updateSources((sources) => sources.filter(({ id }) => id !== sourceId));
        sourceChanges.clear(sourceId);
        if (filter.sourceId === sourceId) {
          if (managing) { setFilter({ location: 'feed' }); setReadFilter('all'); setQuery(''); setSearch(''); setId(undefined); setPanel('list'); }
          else browse({ location: 'feed' });
        }
        sourceNotice('Unsubscribed. Saved articles were kept.');
      }} regenerated={(value) => { updateAlias(() => value, value); sourceNotice('Newsletter address regenerated.'); }} />}
    {dialog === 'book' && <FormDialog title="Add a book" close={closeDialog} busy={busy} submit={submitBook} action={file ? 'Upload book' : 'Import book'}>
      <label className="book-upload"><span>Choose a PDF or EPUB, or drop it here</span><input type="file" name="file" accept=".pdf,.epub,application/pdf,application/epub+zip" disabled={busy} onChange={(event) => { setFile(event.target.files?.[0]); setError(''); }} />{file && <strong>{file.name}</strong>}</label>
      {file && <button className="quiet-button" type="button" disabled={busy} onClick={(event) => { const input = event.currentTarget.form?.elements.namedItem('file'); if (input instanceof HTMLInputElement) input.value = ''; setFile(undefined); setError(''); }}>Clear file</button>}
      <label>Or import by URL<input name="url" type="url" maxLength={8192} placeholder="https://example.org/book.epub" disabled={!!file || busy} /></label>
      <ErrorMessage message={error} />
    </FormDialog>}
    {dialog === 'settings' && <SettingsDialog onConfig={setConfig} close={closeDialog} ended={ended} theme={prefs.theme} changeTheme={(theme) => changePreferences({ theme })} />}
    {(dialog === 'save' || dialog === 'paste' || dialog === 'tags') && <FormDialog title={shown[dialog]} close={closeDialog} busy={busy} submit={submit} action={dialog === 'save' ? 'Save link' : dialog === 'paste' ? 'Save text' : 'Save tags'}>
      {dialog === 'save' && <label>Article URL<input name="value" type="url" maxLength={8192} placeholder="https://example.org/article" required autoFocus /></label>}
      {dialog === 'paste' && <label>Article text<textarea name="value" rows={8} maxLength={200000} required autoFocus /></label>}
      {dialog === 'tags' && <TagEditor busy={busy} key={item?.id} tags={item?.tags ?? []} ai={ai} />}
      <ErrorMessage message={error} />
    </FormDialog>}
  </div>;
}
