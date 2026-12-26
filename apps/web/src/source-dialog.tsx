import { useRef, useState, type FormEvent } from 'react';
import { feedPath, request, webUrl, write, type EmailAlias, type Source } from './api';
import { ErrorMessage, FormDialog } from './ui';

const aliasPath = '/email/alias';
const opmlPath = '/feeds/opml';

export function SourceDialog({ sources, alias, busy, error, close, run, removed }: {
  sources: Source[];
  alias?: EmailAlias;
  busy: boolean;
  error: string;
  close: () => void;
  run: (task: () => Promise<void>) => void;
  removed: (id: string) => void;
}) {
  const subscribeForm = useRef<HTMLFormElement>(null);
  const opmlInput = useRef<HTMLInputElement>(null);
  const [confirm, setConfirm] = useState<{ kind: 'alias' } | { kind: 'rss'; source: Source }>();
  const [copied, setCopied] = useState(false);

  function subscribe(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const url = String(form.get('url') ?? '').trim();
    const title = String(form.get('title') ?? '').trim();
    run(async () => {
      if (!webUrl(url)) throw new Error('Enter an RSS address beginning with https:// or http://.');
      await write('/feeds', 'POST', { url, title: title || undefined });
      subscribeForm.current?.reset();
    });
  }

  function update(event: FormEvent<HTMLFormElement>, feed: Source) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const title = String(form.get('title') ?? '').trim();
    const autoInbox = form.has('autoInbox');
    const fetchFullContent = feed.kind === 'rss' ? form.has('fetchFullContent') : undefined;
    run(() => write(feedPath(feed.id), 'PATCH', { autoInbox, fetchFullContent, title: title || undefined }));
  }

  return <FormDialog title="Manage sources" busy={busy} close={close} className="sources-dialog">
    <section className="source-section">
      <h3>RSS subscriptions</h3>
      <form ref={subscribeForm} className="subscribe-form" onSubmit={subscribe}>
        <label>RSS address<input name="url" type="url" placeholder="https://example.org/feed.xml" maxLength={8192} required /></label>
        <label>Title (optional)<input name="title" maxLength={200} /></label>
        <button className="button primary" disabled={busy}>Subscribe</button>
      </form>
      <div className="actions">
        <input ref={opmlInput} type="file" accept=".opml,.xml,text/xml,application/xml,text/x-opml" hidden onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (file) run(async () => { await request(opmlPath, { method: 'POST', headers: { 'Content-Type': 'application/xml' }, body: file }); });
        }} />
        <button className="button" disabled={busy} onClick={() => opmlInput.current?.click()}>Import OPML</button>
        <a className="button" href={'/api' + opmlPath} download="snatch-feeds.opml">Export OPML</a>
      </div>
    </section>
    <section className="source-section">
      <h3>Email newsletters</h3>
      <p>Use this address to subscribe to newsletters.</p>
      {alias === undefined ? <p role="status">Loading email address...</p> : alias.address ? <>
        <input aria-label="Inbound email address" readOnly value={alias.address} onFocus={(event) => event.currentTarget.select()} />
        <div className="actions">
          <button className="button" disabled={busy} onClick={() => run(async () => { await navigator.clipboard.writeText(alias.address!); setCopied(true); })}>{copied ? 'Copied' : 'Copy address'}</button>
          <button className="button" disabled={busy} onClick={() => setConfirm({ kind: 'alias' })}>Regenerate address</button>
        </div>
      </> : <p>Inbound email is unavailable. Check the server's email domain configuration.</p>}
    </section>
    {sources.length > 0 && <section className="source-section">
      <h3>Source settings</h3>
      {sources.map((feed) => <form className="source-settings" key={JSON.stringify(feed)} onSubmit={(event) => update(event, feed)}>
        <label>Source title<input name="title" defaultValue={feed.title} maxLength={200} required /></label>
        <p className="source-address">{feed.address}</p>
        <label className="source-toggle"><input type="checkbox" name="autoInbox" defaultChecked={feed.autoInbox} /> Send new items to Inbox</label>
        {feed.kind === 'rss' && <label className="source-toggle"><input type="checkbox" name="fetchFullContent" defaultChecked={feed.fetchFullContent} /> Full content</label>}
        <div className="actions"><button className="button" disabled={busy}>Save settings</button>{feed.kind === 'rss' && <button type="button" className="quiet-button" disabled={busy} onClick={() => setConfirm({ kind: 'rss', source: feed })}>Unsubscribe</button>}</div>
      </form>)}
    </section>}
    {confirm && <section className="source-confirm" aria-label="Confirm change">
      <p>{confirm.kind === 'alias' ? 'Regenerating the address disables the current address. Update any existing subscriptions afterwards.' : 'Unsubscribe from ' + (confirm.source.title || confirm.source.address) + '?'}</p>
      <div className="actions">
        <button className="button" disabled={busy} onClick={() => setConfirm(undefined)}>Keep current</button>
        <button className="button primary" disabled={busy} onClick={() => run(async () => {
          if (confirm.kind === 'alias') {
            await write(aliasPath + '/regenerate', 'POST');
            setCopied(false);
          } else {
            await request(feedPath(confirm.source.id), { method: 'DELETE' });
            removed(confirm.source.id);
          }
          setConfirm(undefined);
        })}>{confirm.kind === 'alias' ? 'Regenerate' : 'Confirm unsubscribe'}</button>
      </div>
    </section>}
    <ErrorMessage message={error} />
  </FormDialog>;
}
