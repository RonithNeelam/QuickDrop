// Supabase Auth for the extension pages (popup and the inbox page).
//
// The session is stored in chrome.storage.local, so the user stays signed in
// across browser restarts and every extension page shares one session.
// The access token is a short-lived JWT the Worker verifies; supabase-js
// refreshes it with the refresh token when needed.

import { createClient, type SupportedStorage } from '@supabase/supabase-js';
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
    autoRefreshToken: true,
    detectSessionInUrl: false,
  },
});

/**
 * A valid access token, or `null` when signed out.
 * `minValidityMs`: refresh first if the token expires sooner than this. Uploads ask
 * for a long margin because the token is handed to the background uploader.
 */
export async function getAccessToken(minValidityMs = 60_000): Promise<string | null> {
  const { data } = await supabase.auth.getSession();
  const session = data.session;
  if (!session) return null;
  const expiresAtMs = (session.expires_at ?? 0) * 1000;
  if (expiresAtMs - Date.now() >= minValidityMs) return session.access_token;

  const refreshed = await supabase.auth.refreshSession();
  return refreshed.data.session?.access_token ?? null;
}
