# QuickDrop

Temporary cross-device file inbox: Chrome extension + mobile app share one inbox; files expire and are really deleted.

## Layout
- `backend/workers`: Cloudflare Worker API (Hono 5). `src/app.ts` routes, `auth.ts` Supabase JWT (jose/JWKS), `db.ts` supabase-js, `storage.ts` R2 presign (aws4fetch) + binding, `cleanup.ts` cron, `ports.ts` interfaces (tests use `test/fakes.ts`).
- `supabase/migrations`: schema, RLS, Worker-only SQL functions. Tested on PGlite in `backend/workers/test/migration.test.ts`.
- `packages/shared`: wire types. `packages/validation`: limits and validators (Worker is authoritative). `packages/api`: typed API client (extension now, mobile later).
- `apps/extension`: WXT 0.21 + React 19 + Tailwind 4, MV3. `entrypoints/` popup, inbox page, background (upload queue in storage.session), offscreen (uploader). `src/lib` logic, `src/ui` components.
- `apps/mobile`: not started.
- Docs: `docs/BACKEND.md`, `docs/EXTENSION.md` (how everything works; keep each updated per feature), `docs/TASKS.md` (requirements).

## Commands
- pnpm via corepack: `corepack pnpm install`, `corepack pnpm -r typecheck`, `corepack pnpm -r test`
- Worker: `cd backend/workers && npx vitest run`, `npx wrangler dev`, `npx wrangler deploy --dry-run --outdir <tmp>`
- Extension: `cd apps/extension && corepack pnpm build` (→ `.output/chrome-mv3`, load unpacked), `corepack pnpm dev`, `npx vitest run`. Browser e2e: `CHROME_PATH=<Chrome for Testing> corepack pnpm e2e` (branded Chrome ignores --load-extension).

## Key decisions
- File bytes never pass through the Worker: presigned R2 URLs, 15 min PUT (Content-Type + Content-Length signed), 5 min GET (capped at file expiry).
- Clients only SELECT their own rows; all writes go through the Worker (service_role). Worker-only SQL functions have EXECUTE revoked from anon/authenticated.
- Deletes: R2 first, then row. If the upload URL may be live, keep a `deleted` tombstone (counts toward quota) until cleanup (30 min grace).
- /complete deadline 20 min < cleanup grace 30 min (avoid race).
- Realtime NOT enabled on `files` (DELETE events bypass RLS); use per-user Broadcast later.
- Keyset cursor keeps Postgres µs timestamp strings; never round-trip through JS Date.
- Extension: no host permissions; API + R2 allow `chrome-extension://mnognblemdohipiboopjpbiodihcnlnj` via CORS (manifest `key` pins the ID; R2 rules in `backend/workers/r2-cors.json`).
- Extension uploads run in an offscreen document (survives popup close); files wait in IndexedDB; popup Upload button opens a window because the file dialog closes the popup.

## Environments
- Supabase project `frhlfisnyxmbtplbthra` (us-east-1, free). Migration 20261212000000 applied manually via SQL Editor 2026-12-12. GitHub integration linked but "Deploy to production" OFF: new migrations must be applied deliberately.
- Cloudflare account `74ae695f30f44861847e2ddea3934719`, R2 bucket `quickdrop-files` (ENAM), Worker `quickdrop-api` deployed at https://quickdrop-api.neelamronith29.workers.dev (2026-12-12). Deploy: `npx wrangler deploy --secrets-file .dev.vars` from `backend/workers`.
- Live e2e: `corepack pnpm e2e` in `backend/workers` (needs `wrangler dev` or `API_BASE`); creates and deletes a throwaway user. 32/32 passed local + deployed.
- Publishable key (public): `sb_publishable_sp-QC-Noi3q-EezB7fELsg_VS0RB638`. Secret key lives only in `backend/workers/.dev.vars` / wrangler secrets, never in chat or repo.

## Open problems
- No live sync yet (per-user Broadcast); extension refreshes on open/visibility only. Supabase Site URL still localhost:3000 (confirmation link lands on an error page).
- No orphan sweep (R2 keys without rows, e.g. after user deletion in Supabase).
- Account deletion endpoint, thumbnails, sync, share links: not built.

## Conventions
- Commits authored by the user only, no Claude co-author line. Small frequent commits, pushed.
