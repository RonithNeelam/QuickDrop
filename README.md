# QuickDrop

A universal temporary clipboard for your devices: share a file from your phone, see it in Chrome (and vice versa), preview it without downloading, and let it auto-delete.

## Layout

| Path | What |
|---|---|
| `apps/extension` | Chrome extension — WXT + React + TypeScript + Tailwind |
| `apps/mobile` | iOS/Android app — Expo + React Native + Expo Router |
| `packages/shared` | Shared TypeScript types |
| `packages/validation` | File validation rules and limits |
| `packages/api` | Typed API client used by both apps |
| `backend/workers` | Cloudflare Workers API + cron cleanup |
| `supabase/migrations` | Postgres schema and RLS policies |
| `docs` | Task breakdown and design notes |

## Stack

Supabase (Postgres + Auth) for metadata and sessions, Cloudflare R2 for file bytes (direct client ↔ R2 via short-lived signed URLs), Cloudflare Workers for the API and scheduled cleanup.

## Status

- **Backend:** built and tested locally, not deployed yet. See [docs/BACKEND.md](docs/BACKEND.md) for how it works and the setup steps.
- **Chrome extension, mobile app:** not started.

Requirements: [docs/TASKS.md](docs/TASKS.md).

## Commands

```bash
corepack pnpm install
corepack pnpm -r typecheck
corepack pnpm -r test
cd backend/workers && npx wrangler dev   # needs .dev.vars and wrangler login
```
