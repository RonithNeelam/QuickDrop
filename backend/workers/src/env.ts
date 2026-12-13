/** Bindings, vars and secrets configured in wrangler.jsonc / `wrangler secret put`. */
export interface Env {
  /** R2 bucket binding: used server-side for HEAD and DELETE (no credentials needed). */
  FILES: R2Bucket;
  /** Per-user request limiter. Required: the API refuses to run without it. */
  RATE_LIMITER: RateLimit;

  /** e.g. https://abcd.supabase.co */
  SUPABASE_URL: string;
  /** Supabase secret key (sb_secret_...). Bypasses RLS: Worker only. */
  SUPABASE_SECRET_KEY: string;

  /** Used to build presigned S3-API URLs that clients upload/download with directly. */
  R2_ACCOUNT_ID: string;
  R2_BUCKET_NAME: string;
  R2_ACCESS_KEY_ID: string;
  R2_SECRET_ACCESS_KEY: string;

  /** Comma-separated browser origins allowed to call the API, e.g. chrome-extension://<id>. */
  ALLOWED_ORIGINS: string;
}
