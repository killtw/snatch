import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { api, ApiError, write } from './api';
import type { Preferences } from './reading-preferences';
import { ErrorMessage, FormDialog, ThemeSelect } from './ui';

const sections = ['AI provider', 'MCP', 'Webhooks'] as const;
type Run = (task: () => Promise<void>, failure?: string) => void;

export function SettingsDialog({ onConfig, close, ended, theme, changeTheme }: {
  onConfig: (config: AiConfig) => void; close: () => void; ended: () => void; theme: Preferences['theme']; changeTheme: (theme: Preferences['theme']) => void;
}) {
  const [section, setSection] = useState<typeof sections[number]>('AI provider');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const unauthorized = (cause: unknown) => {
    if (cause instanceof ApiError && cause.status === 401) { ended(); return true; }
    return false;
  };
  const run: Run = (task, failure) => {
    if (busy) return;
    setBusy(true);
    setError('');
    void task().catch((cause: unknown) => {
      if (!unauthorized(cause)) setError(failure ?? (cause instanceof Error ? cause.message : 'Request failed. Try again.'));
    }).finally(() => setBusy(false));
  };

  return <FormDialog title="Settings" busy={busy} close={close} className="sources-dialog phase-three-settings">
    <div className="appearance"><ThemeSelect value={theme} change={changeTheme} /></div>
    <nav aria-label="Settings sections" className="actions settings-nav">
      {sections.map((name) => <button key={name} type="button" className={'button' + (section === name ? ' primary' : '')} aria-pressed={section === name} disabled={busy} onClick={() => { setSection(name); setError(''); }}>{name}</button>)}
    </nav>
    <ErrorMessage message={error} />
    {section === 'AI provider' && <SettingsResource key="provider" load={loadAiConfig} ended={ended}>{(config) => <AiSettings onConfig={onConfig} initial={config} busy={busy} run={run} />}</SettingsResource>}
    {section === 'MCP' && <SettingsResource key="mcp" load={loadTokens} ended={ended}>{(tokens) => <McpSettings initial={tokens} busy={busy} run={run} />}</SettingsResource>}
    {section === 'Webhooks' && <SettingsResource key="webhooks" load={loadTargets} ended={ended}>{(targets) => <WebhookSettings initial={targets} busy={busy} run={run} ended={ended} />}</SettingsResource>}
  </FormDialog>;
}

function SettingsResource<T>({ load, children, ended }: { load: (signal: AbortSignal) => Promise<T>; children: (data: T) => ReactNode; ended: () => void }) {
  const [result, setResult] = useState<{ data: T } | { error: true }>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal).then((data) => {
      if (!controller.signal.aborted) setResult({ data });
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) ended();
      else setResult({ error: true });
    });
    return () => controller.abort();
  }, [load, attempt, ended]);
  if (!result) return <p role="status">Loading...</p>;
  if ('error' in result) return <div><ErrorMessage message="Could not load settings." /><button className="button" onClick={() => { setResult(undefined); setAttempt(attempt + 1); }}>Try again</button></div>;
  return children(result.data);
}

export type AiConfig = { baseUrl: string | null; chatModel: string | null; embeddingModel: string | null; keyConfigured: boolean; autoSummarize: boolean; autoTag: boolean };
const aiPath = '/ai/config';
export const loadAiConfig = (signal: AbortSignal) => api<AiConfig>(aiPath, { signal, cache: 'no-store' });

function AiSettings({ initial, busy, run, onConfig }: { onConfig: (config: AiConfig) => void; initial: AiConfig; busy: boolean; run: Run }) {
  const [config, setConfig] = useState(initial);
  useEffect(() => onConfig(initial), [initial, onConfig]);
  const [saved, setSaved] = useState(false);
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const clear = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('name') === 'clear';
    if (clear && !window.confirm('Clear the AI provider, models, API key and automatic actions?')) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const key = form.elements.namedItem('apiKey') as HTMLInputElement;
    const empty = (name: string) => String(fields.get(name) ?? '').trim();
    setSaved(false);
    run(async () => {
      const next = await write<AiConfig>(aiPath, 'PUT', clear ? {
        baseUrl: null, chatModel: null, embeddingModel: null, autoSummarize: false, autoTag: false,
      } : {
        baseUrl: empty('baseUrl'), chatModel: empty('chatModel'), embeddingModel: empty('embeddingModel') || null,
        ...(key.value.trim() ? { apiKey: key.value.trim() } : {}),
        autoSummarize: fields.has('autoSummarize'), autoTag: fields.has('autoTag'),
      });
      key.value = '';
      setConfig(next);
      onConfig(next);
      setSaved(true);
    }, 'Could not save AI settings. Check the provider URL, models, and API key.');
  }
  return <section className="source-section" aria-labelledby="provider-heading">
    <h3 id="provider-heading">OpenAI-compatible provider</h3>
    <form key={config.baseUrl} autoComplete="off" onSubmit={save} onChange={() => setSaved(false)}>
      <fieldset disabled={busy}>
        <label>Provider base URL<input name="baseUrl" type="url" defaultValue={config.baseUrl ?? ''} placeholder="https://api.openai.com/v1" required /></label>
        <label>Chat model<input name="chatModel" defaultValue={config.chatModel ?? ''} required /></label>
        <label>Embedding model (optional)<input name="embeddingModel" defaultValue={config.embeddingModel ?? ''} /></label>
        <label>API key<input name="apiKey" type="password" autoComplete="new-password" aria-describedby="api-key-help" /></label>
        <p id="api-key-help">{config.keyConfigured ? 'API key configured. Leave this field blank to keep it.' : 'No API key configured.'}</p>
        <label className="source-toggle"><input name="autoSummarize" type="checkbox" defaultChecked={config.autoSummarize} /> Automatically summarize new Inbox items</label>
        <label className="source-toggle"><input name="autoTag" type="checkbox" defaultChecked={config.autoTag} /> Automatically tag new Inbox items</label>
        <div className="actions"><button className="button primary">Save AI settings</button>
          {config.baseUrl && <button className="button" name="clear" formNoValidate>Clear AI settings</button>}
          {saved && <p role="status">AI settings saved.</p>}</div>
      </fieldset>
    </form>
  </section>;
}

type Token = { id: string; name: string; scope: 'read_only' | 'read_write'; createdAt: string };
const tokensPath = '/tokens';
const loadTokens = (signal: AbortSignal) => api<Token[]>(tokensPath, { signal, cache: 'no-store' });

function OneTimeValue({ label, value, dismiss }: { label: string; value: string; dismiss: () => void }) {
  return <div className="one-time-value">
    <p role="status">Copy this value now. It is shown only once.</p>
    <label>{label}<input type="text" readOnly value={value} autoComplete="off" spellCheck={false} onFocus={(event) => event.currentTarget.select()} /></label>
    <button type="button" className="button" onClick={dismiss}>Hide {label.toLowerCase()}</button>
  </div>;
}

function McpSettings({ initial, busy, run }: { initial: Token[]; busy: boolean; run: Run }) {
  const [tokens, setTokens] = useState(initial);
  const [revealed, reveal] = useState<string>();
  const [revoking, setRevoking] = useState<string>();
  const mcpUrl = window.location.origin + '/mcp';
  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    reveal(undefined);
    run(async () => {
      const { token, ...summary } = await write<Token & { token: string }>(tokensPath, 'POST', { name: String(fields.get('name')).trim(), scope: fields.get('scope') });
      setTokens((old) => [summary, ...old]);
      reveal(token);
      form.reset();
    });
  }
  function revoke(id: string) {
    reveal(undefined);
    run(async () => {
      await write(tokensPath + '/' + encodeURIComponent(id), 'DELETE');
      setTokens((old) => old.filter((token) => token.id !== id));
      setRevoking(undefined);
    });
  }
  return <section className="source-section" aria-labelledby="mcp-heading">
    <h3 id="mcp-heading">Connect an MCP client</h3>
    <p>Use Streamable HTTP at <code>{mcpUrl}</code>. Set the <code>Authorization</code> header to <code>Bearer YOUR_TOKEN</code>. Choose read-only for clients that only need to browse or search your library.</p>
    <form onSubmit={create} autoComplete="off">
      <fieldset disabled={busy}>
        <label>Token name<input name="name" maxLength={100} required /></label>
        <label>Token scope<select name="scope"><option value="read_only">Read only</option><option value="read_write">Read and write</option></select></label>
        <div className="actions"><button className="button primary">Create token</button></div>
      </fieldset>
    </form>
    {revealed && <OneTimeValue label="Personal access token" value={revealed} dismiss={() => reveal(undefined)} />}
    <h3 className="settings-subheading">Personal access tokens</h3>
    {!tokens.length && <p>No personal access tokens.</p>}
    <ul className="settings-list">
      {tokens.map((token) => <li key={token.id}>
        <div><strong>{token.name}</strong><p>{token.scope === 'read_only' ? 'Read only' : 'Read and write'} · {new Date(token.createdAt).toLocaleDateString()}</p></div>
        {revoking === token.id ? <div className="actions">
          <button type="button" className="button" disabled={busy} onClick={() => setRevoking(undefined)}>Cancel</button>
          <button type="button" className="button" disabled={busy} onClick={() => revoke(token.id)}>Revoke token</button>
        </div> : <button type="button" className="button" disabled={busy} aria-label={'Revoke ' + token.name} onClick={() => setRevoking(token.id)}>Revoke</button>}
      </li>)}
    </ul>
  </section>;
}

const events = ['item.created', 'item.updated', 'item.archived'] as const;
type TargetFields = { url: string; enabled: boolean; events: string[]; location: string | null; sourceType: string | null; tag: string | null };
type WebhookTarget = TargetFields & { id: string };
type Delivery = { id: string; targetId: string; event: string; status: string; attempts: number; createdAt: string };
const targetsPath = '/outbound/targets';
const targetPath = (id: string) => targetsPath + '/' + encodeURIComponent(id);
const loadTargets = (signal: AbortSignal) => api<WebhookTarget[]>(targetsPath, { signal, cache: 'no-store' });
const loadDeliveries = (signal: AbortSignal) => api<Delivery[]>('/outbound/deliveries', { signal, cache: 'no-store' });

function WebhookSettings({ initial, busy, run, ended }: { initial: WebhookTarget[]; busy: boolean; run: Run; ended: () => void }) {
  const [targets, setTargets] = useState(initial);
  const [editor, setEditor] = useState<'new' | WebhookTarget>();
  const [pending, setPending] = useState<{ id: string; action: 'rotate' | 'delete' }>();
  const [revealed, reveal] = useState<{ value: string; url: string }>();
  const [deliveryVersion, refreshDeliveries] = useState(0);
  function save(fields: TargetFields) {
    reveal(undefined);
    run(async () => {
      if (editor && editor !== 'new') {
        await write(targetPath(editor.id), 'PATCH', fields);
        setTargets((old) => old.map((target) => target.id === editor.id ? { id: editor.id, ...fields } : target));
      } else {
        const { secret, ...target } = await write<WebhookTarget & { secret: string }>(targetsPath, 'POST', fields);
        setTargets((old) => [target, ...old]);
        reveal({ value: secret, url: target.url });
      }
      setEditor(undefined);
    });
  }
  function confirm(target: WebhookTarget, action: 'rotate' | 'delete') {
    reveal(undefined);
    run(async () => {
      if (action === 'rotate') {
        const { secret } = await write<{ secret: string }>(targetPath(target.id) + '/rotate', 'POST');
        reveal({ value: secret, url: target.url });
      } else {
        await write(targetPath(target.id), 'DELETE');
        setTargets((old) => old.filter(({ id }) => id !== target.id));
        refreshDeliveries((value) => value + 1);
      }
      setPending(undefined);
    });
  }
  return <section className="source-section" aria-labelledby="webhook-heading">
    <h3 id="webhook-heading">Webhook targets</h3>
    {revealed && <div><p>Signing secret for <strong>{revealed.url}</strong></p><OneTimeValue label="Signing secret" value={revealed.value} dismiss={() => reveal(undefined)} /></div>}
    {editor === 'new' ? <TargetForm busy={busy} save={save} cancel={() => setEditor(undefined)} /> : <button type="button" className="button primary" disabled={busy} onClick={() => { setEditor('new'); setPending(undefined); }}>Add target</button>}
    {!targets.length && <p>No webhook targets.</p>}
    <ul className="settings-list webhook-targets">
      {targets.map((target) => <li key={target.id}>
        <div><strong>{target.url}</strong><p>{target.enabled ? 'Enabled' : 'Disabled'} · {target.events.join(', ')}</p>
          {(target.location || target.sourceType || target.tag) && <p>Filters: {[target.location, target.sourceType, target.tag].filter(Boolean).join(', ')}</p>}
        </div>
        {editor !== 'new' && editor?.id === target.id ? <TargetForm target={target} busy={busy} save={save} cancel={() => setEditor(undefined)} /> : pending?.id === target.id ? <div className="settings-confirm">
          <p>{pending.action === 'rotate' ? 'The current signing secret will stop working.' : 'Queued deliveries will be canceled. Requests already in flight may still arrive.'}</p>
          <div className="actions"><button type="button" className="button" disabled={busy} onClick={() => setPending(undefined)}>Cancel</button><button type="button" className="button" disabled={busy} onClick={() => confirm(target, pending.action)}>{pending.action === 'rotate' ? 'Rotate signing secret' : 'Delete target'}</button></div>
        </div> : <div className="actions">
          <button type="button" className="button" disabled={busy} onClick={() => { setEditor(target); setPending(undefined); }}>Edit target</button>
          <button type="button" className="button" disabled={busy} onClick={() => { setPending({ id: target.id, action: 'rotate' }); setEditor(undefined); }}>Rotate secret</button>
          <button type="button" className="button" disabled={busy} onClick={() => { setPending({ id: target.id, action: 'delete' }); setEditor(undefined); }}>Delete target</button>
        </div>}
      </li>)}
    </ul>
    <div className="dialog-heading settings-subheading"><h3>Recent deliveries</h3><button type="button" className="button" onClick={() => refreshDeliveries((value) => value + 1)}>Refresh deliveries</button></div>
    <SettingsResource<Delivery[]> key={deliveryVersion} load={loadDeliveries} ended={ended}>{(deliveries) => !deliveries.length ? <p>No deliveries yet.</p> : <ul className="settings-list webhook-targets">
      {deliveries.map((delivery) => <li key={delivery.id}>
        <div><strong>{delivery.event}</strong> · {delivery.status} · {delivery.attempts} {delivery.attempts === 1 ? 'attempt' : 'attempts'}</div>
        <p>{targets.find(({ id }) => id === delivery.targetId)?.url ?? delivery.targetId} · <time dateTime={delivery.createdAt}>{new Date(delivery.createdAt).toLocaleString()}</time></p>
      </li>)}
    </ul>}</SettingsResource>
  </section>;
}

function TargetForm({ target, busy, save, cancel }: { target?: WebhookTarget; busy: boolean; save: (fields: TargetFields) => void; cancel: () => void }) {
  const [error, setError] = useState('');
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const events = fields.getAll('event').map(String);
    if (!events.length) { setError('Select at least one event.'); return; }
    setError('');
    const optional = (name: string) => String(fields.get(name) ?? '').trim() || null;
    save({ url: String(fields.get('url')).trim(), events, location: optional('location'), sourceType: optional('sourceType'), tag: optional('tag'), enabled: fields.has('enabled') });
  }
  return <form onSubmit={submit} autoComplete="off">
    <fieldset disabled={busy}>
      <label>Target URL<input name="url" type="url" maxLength={8192} placeholder="https://example.org/events" defaultValue={target?.url} required /></label>
      <label className="source-toggle"><input name="enabled" type="checkbox" defaultChecked={target?.enabled ?? true} /> Enabled</label>
      <fieldset className="event-filters"><legend>Events</legend>
        {events.map((event) => <label className="source-toggle" key={event}><input name="event" type="checkbox" value={event} defaultChecked={target ? target.events.includes(event) : true} /> {event}</label>)}
      </fieldset>
      <label>Location filter<select name="location" defaultValue={target?.location ?? ''}><option value="">Any location</option><option value="inbox">Inbox</option><option value="later">Later</option><option value="archive">Archive</option><option value="feed">Feed</option></select></label>
      <label>Source type filter<select name="sourceType" defaultValue={target?.sourceType ?? ''}><option value="">Any source type</option><option value="web">Web</option><option value="rss">RSS</option><option value="email">Email</option><option value="pdf">PDF</option><option value="epub">EPUB</option></select></label>
      <label>Tag filter<input name="tag" maxLength={100} defaultValue={target?.tag ?? ''} /></label>
      <ErrorMessage message={error} />
      <div className="actions"><button type="button" className="button" onClick={cancel}>Cancel</button><button className="button primary">{target ? 'Save target' : 'Create target'}</button></div>
    </fieldset>
  </form>;
}
