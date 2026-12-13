import { createApp } from './app.ts';
import { supabaseTokenVerifier } from './auth.ts';
import { runCleanup } from './cleanup.ts';
import { supabaseFileRepo } from './db.ts';
import type { Env } from './env.ts';
import type { Services } from './ports.ts';
import { r2ObjectStore } from './storage.ts';

function buildServices(env: Env): Services {
  return {
    auth: supabaseTokenVerifier(env.SUPABASE_URL),
    files: supabaseFileRepo(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY),
    store: r2ObjectStore(env),
    now: () => new Date(),
  };
}

const app = createApp(buildServices);

export default {
  fetch: app.fetch,

  // Cron Trigger (see wrangler.jsonc): delete expired files and abandoned uploads.
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(
      runCleanup(buildServices(env)).then(
        (r) => {
          if (r.failed) console.error('cleanup finished with errors', r);
          else console.log('cleanup ok', r);
        },
        (err) => console.error('cleanup crashed', err),
      ),
    );
  },
} satisfies ExportedHandler<Env>;
