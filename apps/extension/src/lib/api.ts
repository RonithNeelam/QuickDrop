import { createApiClient } from '@quickdrop/api';
import { API_BASE_URL } from './config';
import { getAccessToken } from './supabase';

/** The API client for extension pages, signed in with the current Supabase session. */
export const api = createApiClient({ baseUrl: API_BASE_URL, getAccessToken: () => getAccessToken() });
