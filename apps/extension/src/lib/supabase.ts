// Supabase Auth for the extension pages (popup, inbox page) and the background worker.
//
// The session is stored in chrome.storage.local, so the user stays signed in
// across browser restarts and every extension page shares one session.
// The access token is a short-lived JWT the Worker verifies; supabase-js
// refreshes it with the refresh token when needed.

import { ApiClientError } from '@quickdrop/api';
import { createClient, isAuthRetryableFetchError, type SupportedStorage } from '@supabase/supabase-js';
import { browser } from 'wxt/browser';
import { SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL } from './config';

const chromeStorage: SupportedStorage = {
  async getItem(key) {
    const items = await browser.storage.local.get(key);
    const value = items[key];
    return typeof value === 'string' ? value : null;
  },
  async setItem(key, value) {
    await browser.storage.local.set({ [key]: value });
  },
  async removeItem(key) {
    await browser.storage.local.remove(key);
  },
};

export const supabase = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
  auth: {
    storage: chromeStorage,
    persistSession: true,
    // Pages refresh in the background while open; the service worker (no window, and
    // stopped when idle) refreshes on demand in getAccessToken instead.
    autoRefreshToken: typeof window !== 'undefined',
    detectSessionInUrl: false,
  },
});

/**
 * A valid access token, or `null` when signed out.
 * `minValidityMs`: refresh first if the token expires sooner than this.
 * Throws a NETWORK ApiClientError when a needed refresh fails because we're offline.
 */
export async function getAccessToken(minValidityMs = 60_000): Promise<string | null> {
  const { data, error } = await supabase.auth.getSession();
  // An expired token that couldn't be refreshed because we're offline is not a sign-out.
  if (error && isAuthRetryableFetchError(error)) throw offline();
  const session = data.session;
  if (!session) return null;
  const expiresAtMs = (session.expires_at ?? 0) * 1000;
  if (expiresAtMs - Date.now() >= minValidityMs) return session.access_token;

  const refreshed = await supabase.auth.refreshSession();
  if (refreshed.error && isAuthRetryableFetchError(refreshed.error)) throw offline();
  return refreshed.data.session?.access_token ?? null;
}

/** The signed-in user's id, or `null`. */
export async function currentUserId(): Promise<string | null> {
  const { data, error } = await supabase.auth.getSession();
  if (error && isAuthRetryableFetchError(error)) throw offline();
  return data.session?.user.id ?? null;
}

function offline() {
  return new ApiClientError('NETWORK', "Can't reach the sign-in service", 0);
}
