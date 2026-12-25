import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, ApiError, type Item } from './api';
import { ErrorMessage } from './ui';

type Insights = { summary: string | null; tags: string[] };
type Action = 'summary' | 'tags' | 'ask';

export function AiPanel({ item, busy, applyTags, ended }: { item: Item; busy: boolean; applyTags: (tags: string[]) => void; ended: () => void }) {
  const path = '/ai/items/' + encodeURIComponent(item.id);
  const [insights, setInsights] = useState<Insights>({ summary: null, tags: [] });
  const [exchange, setExchange] = useState<{ question: string; answer: string }>();
  const [question, setQuestion] = useState('');
  const [pending, setPending] = useState<Action | 'load' | undefined>('load');
  const [error, setError] = useState('');
  const active = useRef<AbortController | null>(null);
  const auth = useRef(ended);
  auth.current = ended;

  useEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    void api<Insights>(path, { signal: controller.signal, cache: 'no-store' }).then((data) => {
      if (!controller.signal.aborted) setInsights(data);
    }).catch((cause: unknown) => {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) auth.current();
      else setError('Could not load saved AI results. You can still try an AI action.');
    }).finally(() => {
      if (!controller.signal.aborted) { active.current = null; setPending(undefined); }
    });
    return () => active.current?.abort();
  }, [path]);

  async function generate(action: Action, prompt?: string) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setPending(action);
    setError('');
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
        if (!controller.signal.aborted) setInsights((current) => ({ ...current, summary }));
      } else {
        const { tags } = await api<Pick<Insights, 'tags'>>(endpoint, options);
        if (!controller.signal.aborted) setInsights((current) => ({ ...current, tags }));
      }
    } catch (cause: unknown) {
      if (controller.signal.aborted) return;
      if (cause instanceof ApiError && cause.status === 401) auth.current();
      else setError('AI request failed. Check your provider in Settings and try again.');
    } finally {
      if (!controller.signal.aborted) { active.current = null; setPending(undefined); }
    }
  }

  function ask(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const prompt = question.trim();
    if (prompt) void generate('ask', prompt);
  }

  const suggested = insights.tags.filter((tag) => !item.tags.includes(tag));
  return <section className="ai-panel" id="reader-ai" aria-label="Article AI" aria-busy={!!pending}>
    <ErrorMessage message={error} />
    {pending && <p role="status">{pending === 'load' ? 'Loading saved AI results...' : pending === 'summary' ? 'Summarizing...' : pending === 'tags' ? 'Finding tags...' : 'Preparing an answer...'}</p>}
    <div className="ai-results" aria-live="polite">
      {insights.summary && <div><h2>Summary</h2><p className="ai-text">{insights.summary}</p></div>}
      {insights.tags.length > 0 && <div><h2>Suggested tags</h2>{suggested.length ? <ul className="chips" aria-label="Suggested tags">{suggested.map((tag) => <li key={tag}>{tag}</li>)}</ul> : <p>All suggested tags are on this article.</p>}</div>}
      {exchange && <div><h2>{exchange.question}</h2><p className="ai-text">{exchange.answer}</p></div>}
    </div>
    <div className="actions">
      <button className="button" disabled={!!pending} onClick={() => void generate('summary')}>{insights.summary ? 'Regenerate summary' : 'Summarize'}</button>
      <button className="button" disabled={!!pending} onClick={() => void generate('tags')}>Suggest tags</button>
      {suggested.length > 0 && <button className="button" disabled={busy || !!pending} onClick={() => applyTags([...new Set([...item.tags, ...suggested])])}>Apply suggested tags</button>}
    </div>
    <form className="ai-question" onSubmit={ask}>
      <label>Ask about this article<input value={question} maxLength={2000} disabled={pending === 'ask'} required onChange={(event) => setQuestion(event.target.value)} /></label>
      <button className="button primary" disabled={!!pending || !question.trim()}>Ask</button>
    </form>
  </section>;
}
