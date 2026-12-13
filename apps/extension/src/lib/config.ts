// Public configuration. None of these values are secrets: the publishable key only
// identifies the Supabase project, and row-level security + the Worker do the protecting.

export const API_BASE_URL = 'https://quickdrop-api.neelamronith29.workers.dev';
export const SUPABASE_URL = 'https://frhlfisnyxmbtplbthra.supabase.co';
export const SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_sp-QC-Noi3q-EezB7fELsg_VS0RB638';

/** How many files upload at the same time. */
export const UPLOAD_CONCURRENCY = 2;
