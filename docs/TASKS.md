# QuickDrop — Task Breakdown

Split by owner: **Backend / Shared** (both apps depend on it), **Chrome Extension**, **Mobile App**.
Phase numbers match the roadmap in the project brief. Build order: Backend/Shared P1–2 → Extension MVP → everything else.

Legend: `[ ]` todo · **MVP** = required for the first working Chrome-extension release.

---

## A. Backend & Shared (both clients depend on this)

### Setup (Phase 1)
- [ ] **MVP** Install pnpm, add root tooling: TypeScript base config, ESLint, Prettier, Vitest
- [ ] **MVP** Create Supabase project (dev); add `supabase/` config + CLI migrations
- [ ] **MVP** Create Cloudflare R2 bucket (dev) with CORS for extension origin and mobile
- [ ] **MVP** Scaffold Cloudflare Worker (`backend/workers`) with Wrangler, secrets via `wrangler secret`
- [ ] GitHub Actions: typecheck + lint + test on PR

### Database & access rules (Phase 2)
- [ ] **MVP** Schema: `profiles`, `files` (id, owner_id, r2_key, name, mime, size, status `pending|ready|deleted`, created_at, expires_at, thumb_key), `devices`, `share_links` (future)
- [ ] **MVP** Row Level Security: users read/delete only their own rows; writes to `files` go through the Worker only
- [ ] **MVP** Index on `expires_at` (cleanup) and `(owner_id, created_at desc)` (inbox)
- [ ] Storage quota columns / per-user usage counter (Phase 4)

### API (Phase 2) — Worker, TypeScript, verifies Supabase JWT on every request
- [ ] **MVP** JWT verification middleware (Supabase JWKS), per-user rate limiting
- [ ] **MVP** `POST /files` — validate name/mime/size/expiry against shared rules, insert `pending` row, return presigned R2 PUT URL (short TTL)
- [ ] **MVP** `POST /files/:id/complete` — confirm object exists in R2 (HEAD), check size matches, mark `ready`
- [ ] **MVP** `GET /files` — list inbox (non-expired, `ready`), cursor pagination
- [ ] **MVP** `GET /files/:id/url?disposition=inline|attachment` — presigned R2 GET URL (short TTL), owner check
- [ ] **MVP** `DELETE /files/:id` — delete R2 object, then row
- [ ] `GET /files/:id/thumb` (or thumbnail key returned in list) — lightweight thumbnails
- [ ] Device registration endpoint (`devices`) for per-device labels/push tokens

### Expiration & quotas (Phase 4)
- [ ] Expiry options enforced server-side: 15m, 1h, 24h, 7d, 30d (paid flag later), manual (no expiry)
- [ ] Cron Trigger cleanup: select expired rows in batches → delete R2 objects → delete rows; idempotent, retry-safe
- [ ] Reaper for abandoned `pending` uploads (never completed) after ~1h
- [ ] R2 lifecycle rule as a backstop so orphaned objects can't live forever
- [ ] Quota enforcement: total bytes per user, max file size, max active files; clear error codes
- [ ] Cleanup observability: log failures, alert on repeated failures

### Shared packages
- [ ] **MVP** `packages/shared`: types for `FileRecord`, API request/response shapes, error codes, expiry enum
- [ ] **MVP** `packages/validation`: max size, allowed/blocked MIME types, filename sanitisation, expiry rules (used by clients *and* Worker — single source of truth)
- [ ] **MVP** `packages/api`: typed fetch client (auth header injection, error mapping, token-refresh hook), works in extension and React Native

### Sync (Phase 6)
- [ ] Decide mechanism: refetch-on-open + Supabase Realtime on `files` (no polling); extension uses it only while popup is open
- [ ] Push notifications for mobile (Expo push) — optional

### Future (Phase 7)
- [ ] Temporary share links (token, expiry, optional password hash), public download route
- [ ] Shared text/URL clipboard (new item kind)
- [ ] Payments / plans (explicitly **not** in MVP), team workspaces

### Architecture flags found while reviewing the brief
- **Popup closes when the OS file picker opens** (Chrome), which kills in-flight uploads. Run uploads in the extension service worker, or open the picker from a side panel / dashboard tab. Decide before building the upload UI.
- **Share sheet needs a custom Expo dev build**, not Expo Go (iOS Share Extension / Android intent filter via config plugin). Plan EAS builds early.
- **Browser-side R2 access needs CORS** on the bucket and presigned-URL signing in the Worker (e.g. `aws4fetch`); verify current R2 presign support before coding.
- **Two backends of record** (Supabase DB + R2) can drift. Make `complete`/delete flows idempotent and let the cron reconcile.
- **Preview ≠ no-download.** PDFs/video preview via `<iframe>`/`<video>` on signed URLs; note the caveat in the UI/README, as the brief says.
- Consider whether D1 (Cloudflare) could replace Postgres to cut a vendor; Supabase is still justified by Auth + Realtime. Keep as-is unless costs say otherwise.

---

## B. Chrome Extension (`apps/extension`)

### Setup (Phase 1)
- [ ] **MVP** WXT + React + TypeScript + Tailwind scaffold; MV3 manifest, minimal permissions (`storage`, host permission for API only)
- [ ] **MVP** Load unpacked in Chrome; hot-reload dev loop works

### MVP (Phase 3)
- [ ] **MVP** Auth: email sign-up / sign-in / sign-out via Supabase Auth; session persisted in `chrome.storage.local`, auto-refresh
- [ ] **MVP** Popup shell: logged-out view, inbox view, empty state
- [ ] **MVP** Upload: file picker, drag-and-drop, paste-from-clipboard; progress; upload survives popup close (service worker)
- [ ] **MVP** Inbox list: name, type icon, size, relative upload time, expiry countdown
- [ ] **MVP** Image preview (lazy-loaded thumbnails, full-res on click) inside the popup
- [ ] **MVP** Manual download (`chrome.downloads` with attachment URL)
- [ ] **MVP** Delete with confirm/undo-style UX
- [ ] **MVP** Error states: offline, expired session, quota exceeded, file too large

### Expiration & polish (Phase 4)
- [ ] Expiry picker on upload (15m / 1h / 24h / 7d / 30d / manual) with remembered default
- [ ] Live countdown, "expiring soon" styling, hide expired items immediately client-side
- [ ] Quota/usage bar

### Previews & organisation
- [ ] PDF preview, video preview, text file preview, other browser-renderable types
- [ ] Search by filename, filter by type, sort by newest/expiring soonest
- [ ] Context-menu action: "Send to QuickDrop" on images/links/selection
- [ ] Larger dashboard page (later) reusing the same components

### Sync (Phase 6)
- [ ] Refresh on popup open; Realtime subscription while open; badge for new files (no background polling)
- [ ] Multi-computer: ensure files from other computers appear identically

### Release
- [ ] Icons, store listing, privacy policy, Chrome Web Store submission

---

## C. Mobile App (`apps/mobile`)

Starts after Backend P1–2 and the extension MVP prove the API.

### Setup & auth (Phase 5)
- [ ] Expo + TypeScript + Expo Router scaffold; EAS dev build config (iOS + Android)
- [ ] Email sign-up / sign-in / sign-out; session in `expo-secure-store`
- [ ] Wire up shared `packages/api`, `validation`, `shared`

### Core features
- [ ] Inbox screen (open app → files immediately visible), pull-to-refresh, empty state
- [ ] Upload from photo library (`expo-image-picker`) incl. screenshots, and videos
- [ ] Upload from file manager (`expo-document-picker`): PDFs, docs
- [ ] Upload progress, cancel, resumable/retry on flaky mobile networks; background upload where feasible
- [ ] Expiry picker + live countdown
- [ ] File preview without persisting: images, video, PDF, text (in-app viewer / WebView on signed URL)
- [ ] Manual download/save to Photos or Files (`expo-media-library`, `expo-sharing`) with permission prompts
- [ ] Delete (swipe action) with confirm

### Share sheet (Phase 5)
- [ ] iOS Share Extension: receive images/files/URLs from other apps
- [ ] Android share intent filter (`SEND` / `SEND_MULTIPLE`)
- [ ] Handle app-cold-start and already-running cases; pick expiry in share UI or use default

### Sync & polish (Phase 6)
- [ ] Refresh on foreground; Realtime while active; optional push notification "new file from your computer"
- [ ] Offline/error handling, haptics, dark mode, accessibility
- [ ] Clear temp/cache files created during preview and upload

### Release
- [ ] App icons/splash, privacy labels, TestFlight + Play internal testing, store submission

---

## Suggested first sprint
1. Backend/Shared: monorepo tooling, Supabase schema + RLS, Worker with `POST /files`, `/complete`, `GET /files`, `GET /files/:id/url`, `DELETE`, shared types/validation, API client.
2. Extension: scaffold, login, upload, list, image preview, download, delete.
3. Then: expiry + cron cleanup + quotas, then mobile.
