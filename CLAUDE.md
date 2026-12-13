# QuickDrop

Temporary cross-device file inbox: Chrome extension + mobile app share one inbox; files expire and are really deleted.

## Layout
- `backend/workers`: Cloudflare Worker API (Hono 5). `src/app.ts` routes, `auth.ts` Supabase JWT (jose/JWKS), `db.ts` supabase-js, `storage.ts` R2 presign (aws4fetch) + binding, `cleanup.ts` cron, `ports.ts` interfaces (tests use `test/fakes.ts`).
- `supabase/migrations`: schema, RLS, Worker-only SQL functions. Tested on PGlite in `backend/workers/test/migration.test.ts`.
- `packages/shared`: wire types. `packages/validation`: limits and validators (Worker is authoritative).
- `apps/extension`, `apps/mobile`: not started.
- Docs: `docs/BACKEND.md` (how everything works, keep it updated per feature), `docs/TASKS.md` (requirements).

## Commands
- pnpm via corepack: `corepack pnpm install`, `corepack pnpm -r typecheck`, `corepack pnpm -r test`
- Worker: `cd backend/workers && npx vitest run`, `npx wrangler dev`, `npx wrangler deploy --dry-run --outdir <tmp>`

## Key decisions
- File bytes never pass through the Worker: presigned R2 URLs, 15 min PUT (Content-Type + Content-Length signed), 5 min GET (capped at file expiry).
- Clients only SELECT their own rows; all writes go through the Worker (service_role). Worker-only SQL functions have EXECUTE revoked from anon/authenticated.
- Deletes: R2 first, then row. If the upload URL may be live, keep a `deleted` tombstone (counts toward quota) until cleanup (30 min grace).
- /complete deadline 20 min < cleanup grace 30 min (avoid race).
- Realtime NOT enabled on `files` (DELETE events bypass RLS); use per-user Broadcast later.
- Keyset cursor keeps Postgres µs timestamp strings; never round-trip through JS Date.

## Environments
- Supabase project `frhlfisnyxmbtplbthra` (us-east-1, free). Migration 20261212000000 applied manually via SQL Editor 2026-12-12. GitHub integration linked but "Deploy to production" OFF: new migrations must be applied deliberately.
- Cloudflare account `74ae695f30f44861847e2ddea3934719`, R2 bucket `quickdrop-files` (ENAM), Worker `quickdrop-api` deployed at https://quickdrop-api.neelamronith29.workers.dev (2026-12-12). Deploy: `npx wrangler deploy --secrets-file .dev.vars` from `backend/workers`.
- Live e2e: `corepack pnpm e2e` in `backend/workers` (needs `wrangler dev` or `API_BASE`); creates and deletes a throwaway user. 32/32 passed local + deployed.
- Publishable key (public): `sb_publishable_sp-QC-Noi3q-EezB7fELsg_VS0RB638`. Secret key lives only in `backend/workers/.dev.vars` / wrangler secrets, never in chat or repo.

## Open problems
- Bucket CORS + `ALLOWED_ORIGINS` not set (needs the extension id).
- No orphan sweep (R2 keys without rows, e.g. after user deletion in Supabase).
- Account deletion endpoint, thumbnails, sync, share links: not built.

## Conventions
- Commits authored by the user only, no Claude co-author line. Small frequent commits, pushed.
