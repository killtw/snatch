import { useEffect, useRef, type FormEvent, type ReactNode } from 'react';
import { themes, type Preferences } from './reading-preferences';

const paths = {
  mark: 'M6 3h12v18l-6-4-6 4z M9 7h6 M9 10h5',
  inbox: 'M4 4h16l2 10v6H2v-6z M2 14h6l2 3h4l2-3h6',
  later: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0z M12 6v6l4 2',
  archive: 'M4 8v12h16V8 M2 4h20v4H2z M10 12h4',
  feed: 'M4 11a9 9 0 0 1 9 9 M4 4a16 16 0 0 1 16 16 M5 19h.01',
  search: 'M17 11a6 6 0 1 1-12 0 6 6 0 0 1 12 0z M16 16l5 5',
  plus: 'M12 5v14 M5 12h14',
  tag: 'M3 4h8l10 10-7 7L3 10z M7 8h.01',
  left: 'M19 12H5 M12 5l-7 7 7 7',
  right: 'M5 12h14 M12 5l7 7-7 7',
  up: 'M6 15l6-6 6 6',
  down: 'M6 9l6 6 6-6',
  more: 'M4 12h1 M11.5 12h1 M19 12h1',
  menu: 'M4 6h16 M4 12h16 M4 18h16',
  external: 'M13 4h7v7 M20 4l-9 9 M10 5H5v14h14v-5',
  read: 'M4 12l5 5L20 6',
  unread: 'M20 12a8 8 0 1 1-16 0 8 8 0 0 1 16 0z',
  logout: 'M12 4H4v16h8 M14 8l4 4-4 4 M9 12h12',
  close: 'M6 6l12 12 M18 6 6 18',
  book: 'M12 6C9 3 5 3 2 4v15c4-1 7 0 10 2 3-2 6-3 10-2V4c-3-1-7-1-10 2z M12 6v15',
  mail: 'M3 5h18v14H3z M3 6l9 7 9-7',
  copy: 'M8 8h12v12H8z M16 8V4H4v12h4',
  edit: 'M4 20l5-1 11-11-4-4L5 15z M14 6l4 4',
  settings: 'M3 6h18 M3 12h18 M3 18h18 M8 3v6 M16 9v6 M10 15v6',
};

export function Icon({ name, size = 'normal' }: { name: keyof typeof paths; size?: 'small' | 'normal' | 'large' | 'hero' }) {
  return <svg aria-hidden="true" className={'icon-' + size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>;
}

export function Brand() {
  return <div className="brand"><span><Icon name="mark" size="large" /></span>Snatch<span className="brand-dot">.</span></div>;
}

export function ErrorMessage({ message }: { message: string }) {
  return message && <p className="error" role="alert">{message}</p>;
}

export function ThemeSelect({ value, change }: { value: Preferences['theme']; change: (theme: Preferences['theme']) => void }) {
  return <label>Theme<select value={value} onChange={(event) => change(event.target.value as Preferences['theme'])}>{themes.map((theme) => <option key={theme}>{theme}</option>)}</select></label>;
}

export function FormDialog({ title, busy, close, submit, children, action, className }: {
  title: string; busy: boolean; close: () => void; submit?: (event: FormEvent<HTMLFormElement>) => void;
  children: ReactNode; action?: string; className?: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} className={className} aria-labelledby="dialog-title" onCancel={(event) => { event.preventDefault(); if (!busy) close(); }}>
    <div className="dialog-heading"><h2 id="dialog-title">{title}</h2><button type="button" className="icon-button" aria-label="Close dialog" onClick={close} disabled={busy}><Icon name="close" /></button></div>
    {submit ? <form onSubmit={submit} className="dialog-form">
      {children}
      <div className="dialog-actions"><button type="button" className="button" onClick={close} disabled={busy}>Cancel</button><button className="button primary" disabled={busy}>{busy ? 'Saving...' : action}</button></div>
    </form> : children}
  </dialog>;
}
