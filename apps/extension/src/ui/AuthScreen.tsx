import { useState, type FormEvent } from 'react';
import { supabase } from '../lib/supabase';
import { Logo } from './icons';

type Mode = 'sign-in' | 'sign-up';

export function AuthScreen() {
  const [mode, setMode] = useState<Mode>('sign-in');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      if (mode === 'sign-in') {
        const { error: err } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
        if (err) setError(err.message === 'Email not confirmed' ? 'Confirm your email first (check your inbox).' : err.message);
      } else {
        const { data, error: err } = await supabase.auth.signUp({ email: email.trim(), password });
        if (err) setError(err.message);
        else if (!data.session) {
          setNotice('Check your email and click the confirmation link, then sign in here.');
          setMode('sign-in');
          setPassword('');
        }
      }
    } catch {
      setError(navigator.onLine ? "Can't reach the sign-in service. Try again." : "You're offline.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex h-full flex-col justify-center gap-5 bg-white p-6 text-neutral-900 dark:bg-neutral-900 dark:text-neutral-100">
      <div className="flex items-center gap-2">
        <Logo className="h-7 w-7" />
        <h1 className="text-lg font-semibold">QuickDrop</h1>
      </div>
      <p className="text-sm text-neutral-500 dark:text-neutral-400">
        {mode === 'sign-in' ? 'Sign in to see your inbox.' : 'Create an account. Files you drop here show up on your phone.'}
      </p>
      <form onSubmit={submit} className="flex flex-col gap-3">
        <input
          type="email"
          required
          autoComplete="email"
          placeholder="Email"
          aria-label="Email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className="rounded-md border border-neutral-300 bg-transparent px-3 py-2 text-sm outline-none focus:border-blue-500 dark:border-neutral-700"
        />
        <input
          type="password"
          required
          minLength={mode === 'sign-up' ? 8 : undefined}
          autoComplete={mode === 'sign-in' ? 'current-password' : 'new-password'}
          placeholder={mode === 'sign-up' ? 'Password (8+ characters)' : 'Password'}
          aria-label="Password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className="rounded-md border border-neutral-300 bg-transparent px-3 py-2 text-sm outline-none focus:border-blue-500 dark:border-neutral-700"
        />
        {error && (
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">
            {error}
          </p>
        )}
        {notice && (
          <p role="status" className="text-sm text-green-700 dark:text-green-400">
            {notice}
          </p>
        )}
        <button
          type="submit"
          disabled={busy}
          className="rounded-md bg-blue-600 px-3 py-2 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-60"
        >
          {busy ? 'Please wait…' : mode === 'sign-in' ? 'Sign in' : 'Create account'}
        </button>
      </form>
      <button
        type="button"
        onClick={() => {
          setMode(mode === 'sign-in' ? 'sign-up' : 'sign-in');
          setError(null);
        }}
        className="text-sm text-blue-600 hover:underline dark:text-blue-400"
      >
        {mode === 'sign-in' ? 'New here? Create an account' : 'Already have an account? Sign in'}
      </button>
    </div>
  );
}
