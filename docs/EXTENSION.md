# QuickDrop Chrome extension: what was built and how it works

This document covers everything in `apps/extension` and the shared API client in `packages/api`: what each part does, how it was built, and the technologies behind it. The backend it talks to is described in [BACKEND.md](BACKEND.md).

**Status (2026-12-12):** first version built and tested end to end against the live backend:
- sign up, sign in, sign out
- inbox with live countdowns
- upload by file picker, drag-and-drop or paste
- background uploads with progress
- image thumbnails and preview
- preview other types in a tab
- download and delete
- search, filter and sort
- usage bar

Not yet built: live sync between devices, the new-file badge, the right-click menu, and a Chrome Web Store listing (see §10).

---

## 1. The big picture

```
 ┌──────────── Chrome extension ─────────────┐
 │ popup / inbox page (React)                │──── sign in ────▶ Supabase Auth
 │   │  saves picked files in IndexedDB      │
 │   ▼  "upload these" (message)             │──── list / delete / signed URLs ──▶ Worker API
 │ background service worker                 │
 │   │  keeps the upload queue               │
 │   ▼  starts                               │
 │ offscreen uploader ───────────────────────│──── create upload / complete ──▶ Worker API
 │                    ───────────────────────│──── PUT bytes ──────────────────▶ R2 (presigned URL)
 └───────────────────────────────────────────┘
```

- **Sign-in:** handled directly by Supabase. The extension keeps the session, and sends its short-lived access token to the Worker on every request.
- **No file bytes through the Worker:** the Worker hands out presigned R2 URLs, the same as for the mobile app. Bytes go straight between the browser and R2.
- **Uploads outlive the popup:** Chrome closes the popup when you click elsewhere, so uploads run in a hidden **offscreen document**. It is a page with no visible window, which Chrome keeps alive until the extension closes it.

## 2. Technologies

| What | Why |
|---|---|
| **WXT 0.21** | Extension framework built on Vite. It generates `manifest.json` from `wxt.config.ts` and the `entrypoints/` folder, bundles each page, and handles dev reloads. |
| **Manifest V3** | The current Chrome extension format. The background is a service worker that Chrome stops when it's idle. |
| **React 19** | The UI. |
| **Tailwind CSS 4** (`@tailwindcss/vite`) | Styling with utility classes. Dark mode follows the system setting. |
| **@supabase/supabase-js 2.120** | Email sign-up and sign-in, the session, and token refresh. |
| **IndexedDB** | Holds picked files until they upload. Messages between extension pages can only carry JSON, not files. |
| **XMLHttpRequest** | Upload with progress. `fetch` can't report upload progress. |
| **Vitest** | Unit tests. **Playwright (playwright-core) + Chrome for Testing** for the real-browser test. |

## 3. Permissions (kept minimal)

`wxt.config.ts` asks for exactly:

| Permission | Why | Install warning? |
|---|---|---|
| `storage` | Keep the login session, the default expiry and the upload queue | No |
| `offscreen` | The hidden uploader page | No |
| `unlimitedStorage` | Queued files (up to 100 MB each) wait in IndexedDB | No |

There are **no host permissions** ("read and change your data on…"). Calls to the API and to R2 are ordinary cross-origin requests, so both have to allow the extension's origin through CORS (§7).

**Fixed extension ID.** The manifest has a `key`: a public key, not a secret. Chrome derives the extension ID from it, so every unpacked install gets the same ID, `mnognblemdohipiboopjpbiodihcnlnj`, and the CORS rules can name exactly that origin. The matching private key was deleted, because nothing needs it. The Chrome Web Store assigns its own ID when the extension is published; the CORS rules then get that ID added.

## 4. Files

```
apps/extension/
  wxt.config.ts            manifest: name, permissions, key; React + Tailwind plugins
  entrypoints/
    popup/                 toolbar popup (380×560) → <App mode="popup">
    inbox/                 same UI as a full page (inbox.html) → <App mode="page">
    background.ts          service worker: upload queue, badge, starts/stops the uploader
    offscreen/             hidden uploader page (offscreen.html)
  src/lib/
    config.ts              API URL, Supabase URL, publishable key (all public)
    supabase.ts            Supabase client; session stored in chrome.storage.local
    api.ts                 API client wired to the current session
    uploads.ts             upload job model, messages, the upload steps, XHR PUT
    jobStore.ts            pure queue transitions (enqueue, next, update, retry, dismiss)
    blobStore.ts           IndexedDB for files waiting to upload
    format.ts              sizes, countdowns, "5m ago", file kinds, search/filter/sort
    errors.ts              API errors → short messages
    settings.ts            remembered expiry choice; device registration
  src/ui/                  React components (App, AuthScreen, Inbox, FileRow, UploadList, PreviewModal, icons)
  test/                    unit tests (Vitest)
  scripts/e2e.mjs          real-browser end-to-end test
  public/icon/             16/32/48/128 px icons (generated)
packages/api/              typed API client shared with the future mobile app
```

## 5. Shared API client: `packages/api`

`createApiClient({ baseUrl, getAccessToken })` returns typed methods for every endpoint:
- `listFiles` and `listAllFiles`
- `createUpload` and `completeUpload`
- `getFileUrl`
- `deleteFile`
- `registerDevice`

How it behaves:
- **Auth:** it sends `Authorization: Bearer <token>`. When there is no token it fails with `UNAUTHORIZED` without making a request.
- **Errors:** an error body `{ error: { code, message } }` becomes an `ApiClientError` with that code. Unknown or non-JSON errors get a code from the HTTP status (401 → `UNAUTHORIZED`, 429 → `RATE_LIMITED`, 5xx → `INTERNAL`, …).
- **No response:** a request that never got one (offline, DNS failure, CORS block) becomes the code `NETWORK` with status 0.
- **Paging:** `listAllFiles` follows the cursor. One page holds 100, which is also the per-user file limit, so it is normally one request.
- **Portable:** it doesn't know where tokens come from, so the mobile app can reuse it with its own secure storage.

## 6. How each feature works

### 6.1 Sign up, sign in, stay signed in, sign out
- `AuthScreen` calls `supabase.auth.signUp` or `signInWithPassword`.
- **Confirm email** is on in Supabase, so sign-up says "check your email", and sign-in before confirming says so too.
- **Staying signed in:** the session (access and refresh token) is stored in `chrome.storage.local` through a small storage adapter. It survives browser restarts, and every extension page shares it.
- **Token freshness:** `getAccessToken()` refreshes the token first if it expires within a minute.
- **Expired session:** if the API answers 401, the extension signs out locally and shows the sign-in screen.
- **Device registration:** after sign-in it registers the browser as a device ("Chrome on macOS") with a random ID kept in storage. This happens at most once a day and also updates "last seen".

### 6.2 Inbox
- **Loading:** on open it calls `listAllFiles()`. It reloads when the page becomes visible again, when the network comes back, and after one of your uploads finishes. It never polls the server on a timer.
- **Each row shows:**
  - a type icon, or a thumbnail for images up to 8 MB, loaded only when the row scrolls into view
  - the name and size
  - "uploaded 5m ago"
  - a live countdown, "Expires in 4m 05s"
- **Countdown timing:** the countdown ticks every second when something expires within the hour, otherwise every 30 s. Countdown and "ago" text are computed locally and never call the server.
- **Expiry:** files whose expiry has passed disappear from the list immediately, without waiting for the server's cleanup.
- **Empty states:** "Your inbox is empty" and "No matching files" each show a short hint.

### 6.3 Upload
- **Three ways in:**
  - the **Upload** button (file picker)
  - drag files onto the popup or page; a "Drop to upload" overlay appears
  - paste files (⌘V / Ctrl+V)
- **Keep for:** a dropdown with 15 min, 1 h, 24 h, 7 days, 30 days or "Until deleted". The choice is remembered in `chrome.storage.local`. The default is 24 h.
- **Instant checks:** each file is checked with the same validation package the API uses, so empty files and files over 100 MB are rejected right away. The API still re-checks everything.
- **Why Upload opens a window from the popup:** Chrome closes the popup as soon as the system file dialog takes focus, which would lose the selection. So in the popup, **Upload** opens the inbox page in a small window, where the picker works normally. Drag-and-drop and paste work directly in the popup.
- **Progress:** an "Uploads" section shows each file's progress bar, then "Uploaded" or "Failed" with the reason and a **Retry** button. "Clear finished" removes finished entries from the list.
- **Badge:** the toolbar icon shows the number of uploads still running.

### 6.4 Background uploads (the important part)
The popup can close at any moment, so uploads don't run in it:

1. **Page:** saves each file in IndexedDB under a random job ID, gets an access token valid for at least 10 more minutes, and sends `uploads/enqueue` to the background.
2. **Background service worker:** adds the jobs to the queue in `chrome.storage.session` (in memory, cleared when the browser closes), then starts the **offscreen uploader**, or wakes it if it's already running.
   - **Serialized:** every change to the queue goes through one lock, so two messages never overwrite each other's changes. Starting and closing the uploader are serialized the same way.
3. **Offscreen uploader:** runs 2 workers. Each one asks the background for the next job (`uploads/next`), and the background marks it started in the same step, so no job is handed out twice. Each job then:
   - **Create:** `POST /v1/files` creates the file record and reserves quota.
   - **PUT:** the bytes go to the presigned R2 URL with `XMLHttpRequest`, so progress is reported, sent at most 4 times a second. The browser sets `Content-Length` from the file, and it must equal the size the URL was signed for, otherwise R2 rejects it.
   - **Complete:** `POST /v1/files/:id/complete`.
   - **On success:** the stored copy in IndexedDB is deleted.
   - **On failure:** the file record is deleted, so the reserved quota frees up immediately. The stored copy is kept so **Retry** works without picking the file again.
4. When both workers have nothing left to do, the uploader tells the background, which closes it if the queue is really empty.
5. **Showing progress:** pages watch the queue through `chrome.storage.onChanged`. Reopening the popup mid-upload shows the live progress.

**Edge cases handled:**
- **The service worker restarts** (Chrome stops it when idle): the queue lives in storage and every message re-reads it. If no uploader is running, any job still marked "uploading" is marked failed (retryable) instead of hanging forever.
- **The browser restarts:** session storage is cleared, and the background deletes all leftover files from IndexedDB.
- **The token:** the uploader can't refresh tokens (offscreen pages only have the messaging API), so the page hands over a token with at least 10 minutes left.
  - **Long queues:** a queue that runs past that time fails with a "sign in again" message, and Retry gets a fresh token.

### 6.5 Preview and download
- **Signed links:** preview asks the API for a signed inline link. Links last up to 5 minutes and are reused until shortly before they expire.
  - **Images** open full-size in a dialog inside the popup (Escape or click to close).
  - **Other types** (PDF, video, audio, text) open in a new browser tab, where Chrome's own viewers display them.
  - **Risky types** (HTML, SVG, scripts) are never shown inline. The API forces them to download, and the extension follows that.
- **Download:** asks for a signed `attachment` link and follows it. R2 answers with `Content-Disposition: attachment` and the original UTF-8 filename, so Chrome saves the file and the page stays put. No `downloads` permission is needed.

### 6.6 Delete
The trash icon asks "Delete? Yes / No" inline. **Yes** calls `DELETE /v1/files/:id`. The server deletes the bytes from R2 first, then the record (see BACKEND.md §6.8), and the row disappears. If the file was already gone (404), the row is simply removed.

### 6.7 Search, filter, sort
All of these run locally on the loaded list:
- **Search:** by name, case-insensitive.
- **Filter:** by type (images, videos, audio, PDFs, text, archives, other), worked out from the file's type.
- **Sort:** newest first, or expiring soonest (files that never expire go last).

### 6.8 Usage bar and errors
- **Usage bar:** shows the total size of the files in the inbox against the 1 GB limit, plus files against the 100-file limit. It turns red above 90%. Uploads still in progress are only counted once they finish.
- **Offline:** an "You're offline" banner appears.
- **Readable errors:** API errors become short messages: too large, storage full, too many files, rate limited, session expired.
- **Tab view:** the expand icon opens the inbox as a full tab.

## 7. CORS (what lets the extension reach the API and R2)

Without host permissions, Chrome applies normal CORS rules to the extension.

| Where | Rule | How it's set |
|---|---|---|
| Worker API | `ALLOWED_ORIGINS = chrome-extension://mnognblemdohipiboopjpbiodihcnlnj` | `backend/workers/wrangler.jsonc`, then deployed |
| R2 bucket | `GET, PUT, HEAD` from that origin, header `content-type`, cache 1 h | `backend/workers/r2-cors.json`, applied with `npx wrangler r2 bucket cors set quickdrop-files --file r2-cors.json` |

Both were checked live: the extension's origin gets `Access-Control-Allow-Origin`, any other origin gets none from the API and a 403 from R2. Native mobile requests send no `Origin`, so they don't need CORS.

## 8. Tests

### 8.1 Unit tests (`corepack pnpm test`)

| Suite | Count | What it covers |
|---|---|---|
| `packages/api/test/api.test.ts` | 10 | Request shape (token, JSON body, no body on GET), URL building and encoding, error-body mapping, fallback codes for non-JSON errors, `NETWORK` on fetch failure, 204 handling, cursor following |
| `apps/extension/test/uploads.test.ts` | 16 | Upload steps: success path, size taken from the stored file, missing file, rollback when the PUT or complete fails, quota errors, rollback that itself fails. Also the pre-checks (empty, over 100 MB, exactly 100 MB), progress throttling, and every queue transition (order, late progress ignored, retry, dismiss, interrupted jobs). |
| `apps/extension/test/format.test.ts` | 25 | Byte sizes, countdowns (including Postgres µs timestamps), "ago" text, file kinds, search/filter/sort, already-expired files hidden, input not mutated |

### 8.2 Real-browser end-to-end test (`apps/extension/scripts/e2e.mjs`)
It loads the built extension into **Chrome for Testing** with Playwright. Branded Chrome ignores `--load-extension`. The test runs against the **live** Worker, Supabase and R2:
- It creates a throwaway, pre-confirmed user through the Supabase admin API.
- It deletes all of that user's files through the API, checks that R2 has nothing left under the user's prefix, then deletes the user.

```bash
cd apps/extension && corepack pnpm build
npx @puppeteer/browsers install chrome@stable --path /tmp/cft     # once, ~400 MB
CHROME_PATH="/tmp/cft/chrome/…/Google Chrome for Testing" corepack pnpm e2e
```

Its 25 checks:
- **Loading and sign-in:**
  - the pinned extension ID
  - the sign-in screen
  - a wrong-password error
  - sign in shows the empty inbox
- **Uploading:**
  - uploading 2 files
  - size and countdown on each row
  - the remembered expiry
  - "Uploaded" status
- **Viewing:**
  - an image thumbnail from R2
  - image preview and Escape to close
  - a text file previewed in a new tab with the right content
  - download with the original name and content
- **Organizing:** search, type filter, sort.
- **Limits and background uploads:**
  - a 100 MB + 1 byte file rejected instantly
  - **an 8 MB upload that finishes after the page that started it was closed**
  - **still signed in after a browser restart**
- **Cleanup:**
  - delete (row gone, server tombstone)
  - usage bar
  - sign out
  - no unexpected console errors
  - nothing left in R2
  - the user deleted

**Result on 2026-12-12: 25/25 passed.** The only HTTP error in the run was the deliberate wrong-password attempt.

## 9. Running it yourself

```bash
corepack pnpm install
cd apps/extension
corepack pnpm build        # output: apps/extension/.output/chrome-mv3
# or: corepack pnpm dev    # opens a Chrome window with the extension and reloads on save
```

**Load it in your Chrome:**
1. Go to `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and pick `apps/extension/.output/chrome-mv3`.
3. Pin QuickDrop from the puzzle-piece menu.

The ID will be `mnognblemdohipiboopjpbiodihcnlnj`.

**About the confirmation email:** the link in Supabase's email confirms the account, then redirects to the project's **Site URL**. That is still Supabase's default (`http://localhost:3000`), so the page after the click shows an error even though confirmation worked. A proper "Email confirmed" page is on the to-do list (§10).

## 10. Not built yet / known limitations

- **Live updates between devices:** a file sent from another device appears when the popup is opened or refreshed, not instantly. That needs the per-user Supabase Broadcast channel planned in BACKEND.md §9. The "new files" badge depends on it too, so for now the badge only counts running uploads.
- **Usage bar:** it adds up the ready files the extension can see. Uploads still in progress and recently deleted files that the server still counts (tombstones, up to 30 min) aren't included, so it can read slightly low. A `GET /v1/usage` endpoint would make it exact.
- **Thumbnails:** they load the full image, which is fine up to 8 MB; bigger images show an icon. Real small thumbnails come with the thumbnails feature.
- **Cancel:** there's no cancel button for a running upload yet (Retry and Dismiss exist).
- **Confirmation email:** it lands on Supabase's default `localhost:3000` (see §9).
- **Later features:** right-click "Send to QuickDrop", a larger dashboard, and the Chrome Web Store listing. Publishing to the store needs the store's extension ID added to both CORS rules.
