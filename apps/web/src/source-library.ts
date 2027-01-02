import { useEffect, useRef, useState } from 'react';
import { api, ApiError, feedPath, write, type Source } from './api';

export type SourceChange =
  | { title: string; autoInbox?: never; fetchFullContent?: never }
  | { title?: never; autoInbox: boolean; fetchFullContent?: never }
  | { title?: never; autoInbox?: never; fetchFullContent: boolean };

type SourceWrite = { change: SourceChange } & ({ state: 'saving' } | { state: 'failed'; error: string });
type SourceUpdate = (sources: Source[]) => Source[];

export const aliasPath = '/email/alias';
export const opmlPath = '/feeds/opml';
export const sourceName = (source: Source) => source.title || source.address;

export function useSourceLibrary(ended: () => void) {
  const [resource, setResource] = useState<{ sources: Source[]; loading: boolean; error?: string }>({ sources: [], loading: true });
  const [version, setVersion] = useState(0);
  const [writes, setWrites] = useState<ReadonlyMap<string, SourceWrite>>(() => new Map());
  const saving = useRef(new Set<string>());
  const refreshWrites = useRef<SourceUpdate[]>(undefined);
  const authorized = useRef(ended);
  authorized.current = ended;

  useEffect(() => {
    const controller = new AbortController();
    const updates: SourceUpdate[] = [];
    refreshWrites.current = updates;
    void api<Source[]>('/feeds', { signal: controller.signal }).then((sources) => {
      if (controller.signal.aborted) return;
      const latest = updates.reduce((loaded, update) => update(loaded), sources);
      refreshWrites.current = undefined;
      setResource({ sources: latest, loading: false });
    }).catch((cause) => {
      if (controller.signal.aborted) return;
      refreshWrites.current = undefined;
      if (cause instanceof ApiError && cause.status === 401) authorized.current();
      else setResource((current) => ({ ...current, loading: false, error: (cause as Error).message }));
    });
    return () => controller.abort();
  }, [version]);

  function updateSources(update: SourceUpdate) {
    refreshWrites.current?.push(update);
    setResource((current) => ({ ...current, sources: update(current.sources) }));
  }

  function reload() {
    setResource((current) => ({ ...current, error: undefined, loading: !current.sources.length }));
    setVersion((current) => current + 1);
  }

  function setWrite(id: string, write?: SourceWrite) {
    setWrites((current) => {
      const next = new Map(current);
      if (write) next.set(id, write);
      else next.delete(id);
      return next;
    });
  }

  async function change(id: string, patch: SourceChange) {
    if (saving.current.has(id)) return false;
    saving.current.add(id);
    setWrite(id, { state: 'saving', change: patch });
    try {
      const updated = await write<Source>(feedPath(id), 'PATCH', patch);
      updateSources((sources) => sources.map((source) => source.id === id ? updated : source));
      setWrite(id);
      return true;
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) ended();
      else setWrite(id, { state: 'failed', change: patch, error: (cause as Error).message });
      return false;
    } finally {
      saving.current.delete(id);
    }
  }

  const sources = resource.sources.map((entry) => {
    const pending = writes.get(entry.id);
    return pending?.state === 'saving' ? { ...entry, ...pending.change } : entry;
  });
  return { ...resource, visibleSources: sources, changes: { writes, change, clear: (id: string) => setWrite(id) }, reload, updateSources };
}

export type SourceChanges = ReturnType<typeof useSourceLibrary>['changes'];
