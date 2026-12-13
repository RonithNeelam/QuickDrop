import type { Session } from '@supabase/supabase-js';
import { useCallback, useEffect, useState } from 'react';
import { clearAccountState } from '../lib/settings';
import { supabase } from '../lib/supabase';
import { AuthScreen } from './AuthScreen';
import { resetUploads } from './enqueue';
import { Inbox } from './Inbox';

export type AppMode = 'popup' | 'page';

export function App({ mode }: { mode: AppMode }) {
  // undefined = still loading the stored session (avoids flashing the sign-in screen).
  const [session, setSession] = useState<Session | null | undefined>(undefined);

  useEffect(() => {
    let active = true;
    supabase.auth.getSession().then(({ data }) => {
      if (active) setSession(data.session);
    });
    const { data } = supabase.auth.onAuthStateChange((_event, next) => setSession(next));
    return () => {
      active = false;
      data.subscription.unsubscribe();
    };
  }, []);

  // Stable identity: Inbox's effects depend on it and must not re-run on auth events.
  const signOut = useCallback(async () => {
    // Stop and drop this account's queued uploads first, so none run under the next account.
    await resetUploads().catch((err) => console.error('QuickDrop: clearing uploads failed', err));
    await supabase.auth.signOut({ scope: 'local' }).catch(() => undefined);
    await clearAccountState();
    setSession(null);
  }, []);

  if (session === undefined) {
    return <div className="flex h-full items-center justify-center p-8 text-sm text-neutral-500">Loading…</div>;
  }
  if (!session) return <AuthScreen />;
  return <Inbox key={session.user.id} mode={mode} email={session.user.email ?? ''} onSignOut={signOut} />;
}
