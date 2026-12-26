import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError, type Item } from './api';
import { ErrorMessage } from './ui';

type Insights = { summary: string | null; tags: string[] };
type SavedInsights = Insights & { pending?: true };
type Action = 'summary' | 'tags' | 'ask';

export type ArticleAi = ReturnType<typeof useArticleAi>;

export function useArticleAi(item: Item | undefined, ended: () => void) {
  const path = item ? '/ai/items/' + encodeURIComponent(item.id) : '';
  const revision = item?.fullContentStatus + ':' + (item?.fullMarkdown || item?.markdown);
  const [source, setSource] = useState({ path, revision });
  const [collapsed, setCollapsed] = useState(false);
  const [automatic, setAutomatic] = useState(false);
  const [insights, setInsights] = useState<Insights>({ summary: null, tags: [] });
  const [exchange, setExchange] = useState<{ question: string; answer: string }>();
  const [question, setQuestion] = useState('');
  const [pending, setPending] = useState<Action | 'load' | undefined>('load');
  const [failure, setFailure] = useState<Action | 'load'>();
  if (source.path !== path || source.revision !== revision) {
    setSource({ path, revision });
    setInsights({ summary: null, tags: [] });
    setExchange(undefined);
    setQuestion('');
    setPending('load');
    setFailure(undefined);
    setCollapsed(false);
    setAutomatic(false);
  }
  const active = useRef<AbortController | null>(null);
  const manualResults = useRef(new Set<keyof Insights>());
  const auth = useRef(ended);
  auth.current = ended;

  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    let timer: number | undefined;
    manualResults.current.clear();

    async function load(initial = false, retries = 0) {
      try {
        const { summary, tags, pending: autoPending } = await api<SavedInsights>(path, { signal: controller.signal, cache: 'no-store' });
        if (controller.signal.aborted) return;
        const keepSummary = manualResults.current.has('summary');
        const keepTags = manualResults.current.has('tags');
        setInsights((current) => ({ summary: keepSummary ? current.summary : summary, tags: keepTags ? current.tags : tags }));
        setAutomatic(!!autoPending);
        if (autoPending) timer = window.setTimeout(() => void load(), 1000);
      } catch (cause: unknown) {
        if (controller.signal.aborted) return;
        if (cause instanceof ApiError && cause.status === 401) auth.current();
        else if (!initial && retries < 3 && (cause instanceof TypeError || (cause instanceof ApiError && cause.status >= 500))) {
          timer = window.setTimeout(() => void load(false, retries + 1), 1000 * 2 ** retries);
        } else { setAutomatic(false); setFailure('load'); }
      } finally {
        if (initial && !controller.signal.aborted) setPending(undefined);
      }
    }

    void load(true);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
      active.current?.abort();
      active.current = null;
    };
  }, [path, revision]);

  async function generate(action: Action, prompt?: string) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setPending(action);
    setFailure(undefined);
    try {
      const endpoint = path + '/' + action;
      const options = { method: 'POST', signal: controller.signal };
      if (action === 'ask') {
        if (!prompt) return;
        const { answer } = await api<{ answer: string }>(endpoint, { ...options, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question: prompt }) });
        if (!controller.signal.aborted) { setExchange({ question: prompt, answer }); setQuestion(''); }
      } else if (action === 'summary') {
        const { summary } = await api<Pick<Insights, 'summary'>>(endpoint, insights.summary
          ? { ...options, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ force: true }) }
          : options);
        if (!controller.signal.aborted) {
          manualResults.current.add('summary');
          setInsights((current) => ({ ...current, summary }));
        }
      } else {
        const { tags } = await api<Pick<Insights, 'tags'>>(endpoint, options);
        if (!controller.signal.aborted) {
          manualResults.current.add('tags');
          setInsights((current) => ({ ...current, tags }));
        }
      }
    } catch (cause: unknown) {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) auth.current();
      else setFailure(action);
    } finally {
      if (!controller.signal.aborted) { active.current = null; setPending(undefined); }
    }
  }

  if (!item) return;
  const summaryVisible = !collapsed && !!(insights.summary || pending === 'summary' || automatic || failure === 'summary' || failure === 'load');
  return { ...insights, pending, automatic, summaryVisible, setCollapsed, generate, exchange, question, setQuestion,
    error: (action: Action) => failure === action ? 'AI request failed. Check your provider in Settings and try again.'
      : failure === 'load' && action !== 'ask' ? 'Could not load saved AI results. You can still try an AI action.' : '',
  };
}

type AiProps = { ai: NonNullable<ArticleAi> };

export function Summary({ ai }: AiProps) {
  const error = ai.error('summary');
  const pending = ai.pending === 'summary';
  if (!ai.summaryVisible) return null;
  return <section className="ai-summary" aria-label="Summary" aria-live="polite">
    {ai.summary && <><div className="summary-heading"><h2>Summary</h2>
      <button className="quiet-button" disabled={!!ai.pending} onClick={() => void ai.generate('summary')}>Regenerate</button>
    </div><p className="ai-text">{ai.summary}</p></>}
    {(pending || (!ai.summary && ai.automatic)) && <p role="status">{pending ? 'Summarizing...' : 'Preparing AI results...'}</p>}
    <ErrorMessage message={error} />
  </section>;
}

export function TagEditor({ tags, ai, busy }: { busy: boolean; tags: string[]; ai: ArticleAi }) {
  const [draft, setDraft] = useState(tags.join(', '));
  const current = draft.split(',').map((tag) => tag.trim()).filter(Boolean);
  const suggested = ai?.tags.filter((tag) => !tags.includes(tag) && !current.includes(tag)) ?? [];
  return <>
    <label>Tags (comma separated)<input name="value" disabled={busy} value={draft} onChange={(event) => setDraft(event.target.value)} autoFocus /></label>
    {ai && <div className="tag-suggestions">
      <button type="button" className="button" disabled={busy || !!ai.pending} onClick={() => void ai.generate('tags')}>Suggest tags</button>
      {(ai.pending === 'tags' || ai.pending === 'load' || (ai.automatic && !ai.tags.length)) && <p role="status">Finding tags...</p>}
      <ErrorMessage message={ai.error('tags')} />
      {suggested.length > 0 && <>
        <ul className="chips" aria-label="Suggested tags">{suggested.map((tag) => <li key={tag}>{tag}</li>)}</ul>
        <button type="button" className="quiet-button" disabled={busy} onClick={() => setDraft([...current, ...suggested].join(', '))}>Apply suggested tags</button>
      </>}
    </div>}
  </>;
}

export function AskPanel({ ai }: AiProps) {
  const { pending, question, setQuestion, exchange, generate } = ai;
  function ask(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (question.trim()) void generate('ask', question.trim());
  }
  return <section className="ai-panel" id="reader-ai" aria-label="Ask AI" aria-busy={pending === 'ask'}>
    <ErrorMessage message={ai.error('ask')} />
    {pending === 'ask' && <p role="status">Preparing an answer...</p>}
    <div className="ai-results" aria-live="polite">
      {exchange && <div><h2>{exchange.question}</h2><p className="ai-text">{exchange.answer}</p></div>}
    </div>
    <form className="ai-question" onSubmit={ask}>
      <label>Ask about this article<input value={question} maxLength={2000} disabled={pending === 'ask'} required onChange={(event) => setQuestion(event.target.value)} /></label>
      <button className="button primary" disabled={!!pending || !question.trim()}>Ask</button>
    </form>
  </section>;
}
