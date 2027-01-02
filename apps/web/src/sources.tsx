import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode, type Ref } from 'react';
import { api, ApiError, feedPath, request, source, webUrl, write, type EmailAlias, type Source } from './api';
import { aliasPath, opmlPath, sourceName, type SourceChange, type SourceChanges } from './source-library';
import { ErrorMessage, FormDialog, Icon } from './ui';

const tabs = [{ value: 'all', label: 'All' }, { value: 'rss', label: 'RSS' }, { value: 'email', label: 'Newsletters' }] as const;
const addTabs = [{ value: 'rss', label: 'RSS' }, { value: 'email', label: 'Newsletters' }] as const;
const sourceOptions = [{ key: 'autoInbox', label: 'Auto-inbox' }, { key: 'fetchFullContent', label: 'Full content' }] as const;
const fieldChange = (field: typeof sourceOptions[number]['key'], checked: boolean): SourceChange =>
  field === 'autoInbox' ? { autoInbox: checked } : { fetchFullContent: checked };

export type CopyAddress = (address: string, message?: string) => void;
export type SourceActionsProps = {
  entry: Source;
  changes: SourceChanges;
  rename: (id: string) => void;
  markRead: (id: string) => void;
  unsubscribe: (entry: Source) => void;
  copy: CopyAddress;
  disabled?: boolean;
};

function Overflow({ label, children, triggerRef }: { label: string; children: ReactNode; triggerRef?: Ref<HTMLButtonElement> }) {
  const id = useId();
  const menu = useRef<HTMLDivElement>(null);
  const anchor = useRef<HTMLButtonElement | null>(null);
  const [expanded, setExpanded] = useState(false);

  function close() {
    menu.current?.hidePopover();
    anchor.current?.focus({ preventScroll: true });
  }

  function position(popup: HTMLDivElement, trigger: HTMLButtonElement) {
    const { right, top, bottom } = trigger.getBoundingClientRect();
    const { width, height } = popup.getBoundingClientRect();
    const margin = parseFloat(getComputedStyle(popup).paddingTop);
    popup.style.left = Math.max(margin, Math.min(right - width, window.innerWidth - width - margin)) + 'px';
    popup.style.top = Math.max(margin, bottom + height <= window.innerHeight - margin ? bottom : top - height) + 'px';
  }

  return <>
    <button ref={(element) => {
      anchor.current = element;
      if (typeof triggerRef === 'function') triggerRef(element);
      else if (triggerRef) triggerRef.current = element;
    }} type="button" className="icon-button source-overflow" aria-label={label} title={label}
      aria-haspopup="menu" aria-expanded={expanded} aria-controls={id} popoverTarget={id}><Icon name="more" size="small" /></button>
    <div id={id} ref={menu} popover="auto" role="menu" aria-label={label} className="source-menu"
      onToggle={(event) => {
        const open = event.newState === 'open';
        setExpanded(open);
        if (!open || !anchor.current) return;
        position(event.currentTarget, anchor.current);
        event.currentTarget.querySelector<HTMLElement>('[role^="menuitem"]:not(:disabled)')?.focus({ preventScroll: true });
      }}
      onClickCapture={(event) => {
        if (event.target instanceof Element && event.target.closest('[role="menuitem"]:not([data-keep-open], :disabled)')) close();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') { event.preventDefault(); close(); return; }
        if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const items = [...event.currentTarget.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)')];
        const index = items.findIndex((item) => item === event.target);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
          : (index + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
        items[next]?.focus();
      }}>{children}</div>
  </>;
}

export function SourceActions({ entry, changes, rename, markRead, unsubscribe, copy, disabled, triggerRef }: SourceActionsProps & { triggerRef?: Ref<HTMLButtonElement> }) {
  const pending = changes.writes.get(entry.id);
  const saving = pending?.state === 'saving';
  return <Overflow label={'Actions for ' + sourceName(entry)} triggerRef={triggerRef}>
    <button type="button" role="menuitem" disabled={saving} onClick={() => rename(entry.id)}>Rename</button>
    {sourceOptions.filter(({ key }) => key !== 'fetchFullContent' || entry.kind === 'rss').map(({ key, label }) =>
      <button key={key} type="button" role="menuitemcheckbox" aria-checked={entry[key]} aria-disabled={saving || undefined}
        onClick={() => { if (!saving) void changes.change(entry.id, fieldChange(key, !entry[key])); }}>{label}<span className="source-switch-track" /></button>)}
    {saving && <p className="source-menu-status" role="status">Saving...</p>}
    {pending?.state === 'failed' && <>
      <ErrorMessage message={pending.error} />
      <button type="button" role="menuitem" data-keep-open onClick={(event) => {
        event.currentTarget.closest('[role="menu"]')?.querySelector<HTMLElement>('[role="menuitemcheckbox"]')?.focus();
        void changes.change(entry.id, pending.change);
      }}>Retry saving</button>
    </>}
    <button type="button" role="menuitem" disabled={disabled} onClick={() => markRead(entry.id)}>Mark all read</button>
    <button type="button" role="menuitem" onClick={() => copy(entry.address, entry.kind === 'rss' ? 'RSS URL copied.' : 'Address copied.')}>{entry.kind === 'rss' ? 'Copy URL' : 'Copy address'}</button>
    {entry.kind === 'rss' && <button type="button" role="menuitem" className="source-danger-text" disabled={saving} onClick={() => unsubscribe(entry)}>Unsubscribe</button>}
  </Overflow>;
}

function NewsletterAddress({ alias, error, copy, retry, regenerate }: {
  alias?: EmailAlias; error?: string; copy: (address: string) => Promise<void> | void; retry: () => void; regenerate?: () => void;
}) {
  const [feedback, setFeedback] = useState<{ address: string; error?: string }>();
  const currentFeedback = feedback?.address === alias?.address ? feedback : undefined;
  return <section className="newsletter-address" aria-label="Newsletter address">
    <div className="newsletter-address-heading"><h2>Newsletter address</h2>
      {alias?.address && regenerate && <Overflow label="Newsletter actions"><button type="button" role="menuitem" className="source-danger-text" onClick={regenerate}>Regenerate address</button></Overflow>}
    </div>
    {error ? <><ErrorMessage message={error} /><button className="button" onClick={retry}>Try again</button></>
      : !alias ? <p role="status">Loading newsletter address...</p>
        : alias.address ? <>
          <p>Use this address when signing up for newsletters.</p>
          <div className="newsletter-copy">
            <input aria-label="Inbound email address" readOnly value={alias.address} onFocus={(event) => event.currentTarget.select()} />
            <button type="button" className="button" onClick={async () => {
              const address = alias.address!;
              try { await copy(address); setFeedback({ address }); }
              catch (cause) { setFeedback({ address, error: (cause as Error).message }); }
            }}>{currentFeedback && !currentFeedback.error ? 'Copied' : 'Copy address'}</button>
          </div>
          <ErrorMessage message={currentFeedback?.error ?? ''} />
        </> : <p>Inbound email is unavailable. Check the server’s email domain configuration.</p>}
  </section>;
}

function RenameInput({ entry, finish }: { entry: Source; finish: (title?: string, keyboard?: boolean) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const finished = useRef(false);
  useEffect(() => { input.current?.focus(); input.current?.select(); }, []);
  function end(title?: string, keyboard?: boolean) {
    if (finished.current) return;
    finished.current = true;
    const trimmed = title?.trim();
    finish(trimmed && trimmed !== sourceName(entry) ? trimmed : undefined, keyboard);
  }
  return <input ref={input} className="source-title-input" aria-label="Source title" defaultValue={sourceName(entry)} maxLength={512}
    onBlur={(event) => end(event.currentTarget.value)} onKeyDown={(event) => {
      if (event.nativeEvent.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return;
      event.preventDefault();
      end(event.key === 'Enter' ? event.currentTarget.value : undefined, true);
    }} />;
}

function SourceRow({ entry, editing, finishRename, open, ...actions }: SourceActionsProps & {
  editing: boolean; finishRename: () => void; open: (id: string) => void;
}) {
  const renameButton = useRef<HTMLButtonElement>(null);
  const pending = actions.changes.writes.get(entry.id);
  const saving = pending?.state === 'saving';
  const name = sourceName(entry);
  return <li className="source-row">
    <span className="source-kind" title={entry.kind === 'rss' ? 'RSS' : 'Newsletter'}><Icon name={entry.kind === 'rss' ? 'feed' : 'mail'} size="small" /></span>
    <div className="source-identity">
      {editing ? <RenameInput entry={entry} finish={(title, keyboard) => {
        finishRename();
        if (title !== undefined) void actions.changes.change(entry.id, { title });
        if (keyboard) requestAnimationFrame(() => {
          if (renameButton.current?.disabled) renameButton.current.closest('li')?.querySelector<HTMLElement>('.source-entry')?.focus({ preventScroll: true });
          else renameButton.current?.focus({ preventScroll: true });
        });
      }} /> : <>
        <button className="source-entry" type="button" onClick={() => open(entry.id)}>
          <strong>{name}</strong><span title={entry.address}>{entry.kind === 'rss' ? source(entry.address) : entry.address}</span>
        </button>
        <button type="button" ref={renameButton} className="icon-button source-pencil" aria-label={'Rename ' + name} title="Rename" disabled={saving} onClick={() => actions.rename(entry.id)}><Icon name="edit" size="small" /></button>
      </>}
    </div>
    <div className="source-options">
      {sourceOptions.filter(({ key }) => key !== 'fetchFullContent' || entry.kind === 'rss').map(({ key, label }) =>
        <label key={key} className="source-switch">
          <input type="checkbox" role="switch" checked={entry[key]} disabled={saving} onChange={(event) => void actions.changes.change(entry.id, fieldChange(key, event.currentTarget.checked))} />
          <span className="source-switch-track" aria-hidden="true" />{label}
        </label>)}
    </div>
    <SourceActions entry={entry} {...actions} />
    {pending && <div className="source-write-status">
      {pending.state === 'saving' ? <span role="status">Saving...</span> : <>
        <ErrorMessage message={pending.error} />
        <button type="button" className="quiet-button" onClick={() => void actions.changes.change(entry.id, pending.change)}>Retry</button>
      </>}
    </div>}
  </li>;
}

export function SourcesPage({ sources, loading, error, reload, changes, renameId, rename, finishRename, markRead, unsubscribe, open, back, add, openNavigation, navToggle, drawerOpen,
  alias, aliasError, reloadAlias, regenerate, notice, handleError, copy,
}: Pick<SourceActionsProps, 'changes' | 'rename' | 'markRead' | 'unsubscribe' | 'copy'> & {
  sources: Source[]; loading: boolean; error?: string; reload: () => void; renameId?: string; finishRename: () => void;
  open: (id: string) => void; back: () => void; add: () => void;
  openNavigation: () => void; navToggle: Ref<HTMLButtonElement>; drawerOpen: boolean;
  alias?: EmailAlias; aliasError?: string; reloadAlias: () => void; regenerate: () => void;
  notice: (message: string) => void; handleError: (cause: unknown) => void;
}) {
  const [tab, setTab] = useState<typeof tabs[number]['value']>('all');
  const [query, setQuery] = useState('');
  const [autoInbox, setAutoInbox] = useState(false);
  const [fullContent, setFullContent] = useState(false);
  const [importing, setImporting] = useState(false);
  const opml = useRef<HTMLInputElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const panel = useId();
  const search = query.trim().toLowerCase();
  const matching = sources.filter((entry) => (tab === 'all' || entry.kind === tab)
    && (!search || sourceName(entry).toLowerCase().includes(search) || entry.address.toLowerCase().includes(search))
    && (!autoInbox || entry.autoInbox) && (!fullContent || tab === 'email' || entry.kind === 'rss' && entry.fetchFullContent));
  const rssCount = sources.filter(({ kind }) => kind === 'rss').length;
  const counts = { all: sources.length, rss: rssCount, email: sources.length - rssCount };

  useEffect(() => { if (!renameId) heading.current?.focus({ preventScroll: true }); }, []);

  async function importFile(file: File) {
    setImporting(true);
    try {
      const { imported } = await api<{ imported: number }>(opmlPath, { method: 'POST', headers: { 'Content-Type': 'application/xml' }, body: file });
      reload();
      notice('Imported ' + imported + (imported === 1 ? ' feed.' : ' feeds.'));
    } catch (cause) { handleError(cause); }
    finally { setImporting(false); }
  }

  return <main className="sources-page" aria-labelledby="sources-title" inert={drawerOpen}>
    <div className="sources-shell">
      <header className="sources-header">
        <div className="sources-back-bar">
          <button type="button" ref={navToggle} className="icon-button drawer-only" aria-label="Open navigation" aria-controls="library-navigation" aria-expanded={drawerOpen} onClick={openNavigation}><Icon name="menu" size="small" /></button>
          <button className="source-back button" onClick={back}><Icon name="left" size="small" />Back to reading</button>
        </div>
        <div className="sources-heading">
          <h1 id="sources-title" ref={heading} tabIndex={-1}>Sources</h1>
          <div className="sources-actions">
            <button type="button" className="button primary" onClick={add}><Icon name="plus" size="small" />Add</button>
            <Overflow label="Sources actions">
              <button type="button" role="menuitem" disabled={importing} onClick={() => opml.current?.click()}>Import OPML</button>
              <a role="menuitem" href={'/api' + opmlPath} download="snatch-feeds.opml">Export OPML</a>
            </Overflow>
            <input ref={opml} type="file" aria-label="OPML file" accept=".opml,.xml,text/xml,application/xml,text/x-opml" hidden onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (file) void importFile(file);
            }} />
          </div>
        </div>
        {importing && <span role="status">Importing OPML...</span>}
      </header>
      <div className="sources-toolbar">
        <div className="source-tabs" role="tablist" aria-label="Source type" onKeyDown={(event) => {
          const index = tabs.findIndex(({ value }) => value === tab);
          const next = event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length
            : event.key === 'ArrowRight' ? (index + 1) % tabs.length : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : -1;
          if (next < 0) return;
          event.preventDefault();
          setTab(tabs[next].value);
          event.currentTarget.querySelectorAll('button')[next]?.focus();
        }}>
          {tabs.map(({ value, label }) => <button type="button" role="tab" key={value} id={panel + value} aria-controls={panel} aria-selected={tab === value} tabIndex={tab === value ? 0 : -1} onClick={() => setTab(value)}>{label}<span>{counts[value]}</span></button>)}
        </div>
        <div className="sources-filters" role="group" aria-label="Filter sources">
          <label className="search"><Icon name="search" size="small" /><input type="search" aria-label="Search sources" placeholder="Search by title or address" value={query} onChange={(event) => setQuery(event.currentTarget.value)} /></label>
          <div className="source-filter-options">
            <button type="button" className="button" aria-pressed={autoInbox} onClick={() => setAutoInbox(!autoInbox)}>Auto-inbox</button>
            {tab !== 'email' && <button type="button" className="button" aria-pressed={fullContent} onClick={() => setFullContent(!fullContent)}>Full content</button>}
          </div>
        </div>
      </div>
      <div role="tabpanel" id={panel} aria-labelledby={panel + tab}>
        {tab === 'email' && <NewsletterAddress alias={alias} error={aliasError} copy={copy} retry={reloadAlias} regenerate={regenerate} />}
        {error && <div className="sources-empty"><ErrorMessage message={error} /><button className="button" onClick={reload}>Try again</button></div>}
        {matching.length ? <ul className="source-rows" aria-label="Sources">
            {matching.map((entry) => {
              const pending = changes.writes.get(entry.id);
              const shown = pending?.state === 'saving' ? { ...entry, ...pending.change } : entry;
              return <SourceRow key={entry.id} entry={shown} editing={renameId === entry.id} finishRename={finishRename} open={open}
                changes={changes} rename={rename} markRead={markRead} unsubscribe={unsubscribe} copy={copy} />;
            })}
          </ul> : loading ? <p className="sources-empty" role="status">Loading sources...</p>
            : !error && <div className="sources-empty"><p>{search || autoInbox || fullContent && tab !== 'email' ? 'No sources match your filters.' : 'No ' + (tab === 'all' ? 'sources' : tab === 'rss' ? 'RSS feeds' : 'newsletters') + ' yet.'}</p></div>}
      </div>
    </div>
  </main>;
}

export function AddSourceDialog({ alias, aliasError, reloadAlias, copy, register, rename, keepTitle, added, close, ended }: {
  alias?: EmailAlias; aliasError?: string; reloadAlias: () => void; copy: (address: string) => Promise<void>; register: (entry: Source) => void;
  rename: (id: string, title: string) => Promise<boolean>; keepTitle: (id: string) => void; added: (id: string) => void; close: () => void; ended: () => void;
}) {
  const [kind, setKind] = useState<Source['kind']>('rss');
  const [step, setStep] = useState<'discovering' | 'renaming'>();
  const [error, setError] = useState('');
  const [subscription, setSubscription] = useState<{ id: string; title: string }>();

  async function saveTitle(id: string, title: string) {
    setStep('renaming');
    if (await rename(id, title)) added(id);
    else {
      setError('Feed subscribed. The custom title could not be saved.');
      setStep(undefined);
    }
  }

  function finish(keep?: boolean) {
    if (subscription) {
      if (keep) keepTitle(subscription.id);
      added(subscription.id);
    } else close();
  }

  async function subscribe(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const url = String(form.get('url') ?? '').trim();
    const title = String(form.get('title') ?? '').trim();
    setError('');
    if (!webUrl(url)) { setError('Enter a website or RSS URL beginning with https:// or http://.'); return; }
    setStep('discovering');
    try {
      const entry = await write<Source>('/feeds', 'POST', { url });
      register(entry);
      if (title) {
        setSubscription({ id: entry.id, title });
        await saveTitle(entry.id, title);
      } else added(entry.id);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) ended();
      else setError((cause as Error).message);
      setStep(undefined);
    }
  }

  return <FormDialog title="Add a source" className="add-source-dialog" busy={!!step} close={() => finish()}>
    <div className="source-tabs" role="group" aria-label="Source type">
      {addTabs.map(({ value, label }) => <button type="button" key={value} aria-pressed={kind === value} disabled={!!step || !!subscription} onClick={() => { setKind(value); setError(''); }}>{label}</button>)}
    </div>
    {kind === 'email' ? <NewsletterAddress alias={alias} error={aliasError} copy={copy} retry={reloadAlias} /> : subscription ? <div className="source-dialog-body">
      <ErrorMessage message={error} />
      <div className="dialog-actions">
        <button className="button" disabled={!!step} onClick={() => finish(true)}>Keep discovered title</button>
        <button className="button primary" disabled={!!step} onClick={() => { setError(''); void saveTitle(subscription.id, subscription.title); }}>{step ? 'Saving title...' : 'Retry title'}</button>
      </div>
    </div> : <form className="add-source-form" onSubmit={(event) => void subscribe(event)}>
      <label>Website or RSS URL<input name="url" type="url" placeholder="https://example.org" maxLength={8192} required autoFocus disabled={!!step} /></label>
      <label>Title (optional)<input name="title" maxLength={512} disabled={!!step} /></label>
      <ErrorMessage message={error} />
      <div className="dialog-actions">
        <button type="button" className="button" disabled={!!step} onClick={close}>Cancel</button>
        <button className="button primary" disabled={!!step}>Subscribe</button>
      </div>
      {step === 'discovering' && <p role="status">Finding and subscribing to the feed...</p>}
    </form>}
  </FormDialog>;
}

export type SourceConfirmation = { kind: 'unsubscribe'; entry: Source } | { kind: 'regenerate' };

export function SourceConfirmDialog({ target, close, removed, regenerated, ended }: {
  target: SourceConfirmation; close: () => void; removed: (id: string) => void; regenerated: (alias: EmailAlias) => void; ended: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const title = target.kind === 'unsubscribe' ? 'Unsubscribe from ' + sourceName(target.entry) + '?' : 'Regenerate newsletter address?';

  async function confirm() {
    setBusy(true);
    setError('');
    try {
      if (target.kind === 'unsubscribe') {
        await request(feedPath(target.entry.id), { method: 'DELETE' });
        removed(target.entry.id);
      } else regenerated(await write<EmailAlias>(aliasPath + '/regenerate', 'POST'));
      close();
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) ended();
      else setError((cause as Error).message);
      setBusy(false);
    }
  }

  return <FormDialog title={title} busy={busy} close={close} className="source-confirm-dialog">
    <div className="source-dialog-body">
      <p>{target.kind === 'unsubscribe' ? 'New articles will stop arriving. Your saved articles will be kept.' : 'The current address will stop accepting mail. Update your newsletter subscriptions with the new address.'}</p>
      <ErrorMessage message={error} />
      <div className="dialog-actions">
        <button type="button" className="button" disabled={busy} onClick={close} autoFocus>Cancel</button>
        <button type="button" className="button danger" disabled={busy} onClick={() => void confirm()}>{busy ? 'Working...' : target.kind === 'unsubscribe' ? 'Unsubscribe' : 'Regenerate address'}</button>
      </div>
    </div>
  </FormDialog>;
}
