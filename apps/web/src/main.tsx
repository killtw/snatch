import { createRoot } from 'react-dom/client';
import { useEffect, useState, type FormEvent } from 'react';
import { api, ApiError, write, type Session } from './api';
import { Workspace } from './workspace';
import { Brand, ErrorMessage } from './ui';
import './style.css';

function App() {
  const [session, setSession] = useState<Session>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [signup, setSignup] = useState(false);

  async function loadSession() {
    setError('');
    try {
      setSession(await api<Session>('/auth/me'));
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) setSession({ user: null, allowSignup: false });
      else setError((cause as Error).message);
    }
  }

  useEffect(() => { void loadSession(); }, []);

  async function authenticate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    try {
      await write(signup ? '/auth/signup' : '/auth/login', 'POST', { email: form.get('email'), password: form.get('password') });
      await loadSession();
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (session?.user) return <Workspace email={session.user.email} ended={() => setSession({ ...session, user: null })} />;
  return <main className="entry">
    <div className="entry-card">
      <Brand />
      {!session ? error ? <><ErrorMessage message={error} /><button className="button" onClick={loadSession}>Try again</button></> : <p role="status">Opening your library...</p> : <>
        <h1>{signup ? 'Create your account' : 'Sign in'}</h1>
        <form key={String(signup)} onSubmit={authenticate}>
          <label>Email<input type="email" name="email" autoComplete="email" required /></label>
          <label>Password<input type="password" name="password" autoComplete={signup ? 'new-password' : 'current-password'} required /></label>
          <ErrorMessage message={error} />
          <button className="button primary" disabled={busy}>{busy ? 'Please wait...' : signup ? 'Create account' : 'Sign in'}</button>
        </form>
        {session.allowSignup && <button className="quiet-button" disabled={busy} onClick={() => { setError(''); setSignup(!signup); }}>{signup ? 'Back to sign in' : 'Create an account'}</button>}
      </>}
    </div>
  </main>;
}

createRoot(document.getElementById('root')!).render(<App />);
