# QuickDrop Backend — What Was Built and How It Works

This document explains every piece of the backend: **what** it is, **how** it was built, and **which technologies** it uses. It's updated as features are added.

- Code: `backend/workers` (API), `supabase/migrations` (database), `packages/shared` and `packages/validation` (shared code)
- Status: built and tested locally. **Supabase is set up** (§11). The Worker isn't deployed yet; that needs Cloudflare (see [Setup](#11-setup-what-you-need-to-do)).

---

## 1. The big picture

```
 Chrome extension / Mobile app
        │  1. sign in (Supabase Auth) → gets an access token (JWT)
        │
        │  2. API calls with "Authorization: Bearer <token>"
        ▼
 ┌──────────────────────────┐       metadata (rows)      ┌────────────────────┐
 │ Cloudflare Worker (API)  │ ─────────────────────────▶ │ Supabase Postgres  │
 │  backend/workers         │                            │  files, devices,   │
 │  - checks the token      │                            │  profiles + RLS    │
 │  - checks quota/limits   │                            └────────────────────┘
 │  - signs short-lived     │
 │    R2 URLs               │      HEAD / DELETE          ┌────────────────────┐
 │  - cron cleanup          │ ─────────────────────────▶ │ Cloudflare R2      │
 └──────────────────────────┘                            │  the file bytes    │
        ▲                                                └────────────────────┘
        │  3. app uploads/downloads bytes DIRECTLY to/from R2   ▲
        └────────────────── using the signed URL ───────────────┘
```

**Key design choice:** file bytes never pass through the Worker. The Worker only hands out signed URLs that work for a few minutes, and the app talks to R2 directly. This keeps the Worker fast and cheap: Workers bill per request, not per byte, and R2 has no download (egress) fees.

| Concern | Technology | Why |
|---|---|---|
| API | Cloudflare Workers + [Hono](https://hono.dev) 5 | Runs close to users, has a generous free tier, and comes with built-in cron and R2 bindings. Hono gives routing, middleware and CORS in a tiny package. |
| Database | Supabase Postgres | Stores metadata only. Row Level Security (RLS) protects data, and Realtime can push changes to apps. |
| Login | Supabase Auth | Email accounts now; Google and Apple sign-in later. |
| File storage | Cloudflare R2 | S3-compatible, with no egress fees. |
| Token check | [jose](https://github.com/panva/jose) | Standard JWT and JWKS library that works on Workers. |
| URL signing | [aws4fetch](https://github.com/mhart/aws4fetch) | Tiny AWS Signature V4 signer. R2 speaks the S3 protocol, so S3 presigning works. |
| DB client | supabase-js | Official client; calls Postgres through Supabase's REST API. |
| Tests | Vitest + PGlite | Unit tests, plus a real Postgres (compiled to WebAssembly) that runs the actual migration. |
| Monorepo | pnpm workspaces | One repo for the extension, the mobile app, shared code and the backend. |

---

## 2. Monorepo tooling

**What:** The base project setup that every package uses.

**How:**
- `pnpm-workspace.yaml` lists `apps/*`, `packages/*` and `backend/*` as workspace packages. Packages depend on each other with `"workspace:*"`.
- `package.json` pins pnpm 12 through `packageManager`. Run it with `corepack pnpm ...` (corepack ships with Node).
- `tsconfig.base.json` holds strict TypeScript settings shared by every package. These include `strict` and `noUncheckedIndexedAccess`, which makes array lookups possibly `undefined` so bugs show up at compile time.
- Shared packages export their `.ts` source directly (`"exports": "./src/index.ts"`), with no build step. Wrangler (Worker bundler), WXT (extension) and Expo (mobile) all compile TypeScript themselves.
- `pnpm-workspace.yaml` → `allowBuilds` lets only `esbuild` and `workerd` run install scripts. Wrangler needs both to download its binaries. pnpm blocks install scripts by default for supply-chain safety.

**Commands (from the repo root):**
```bash
corepack pnpm install          # install everything
corepack pnpm -r typecheck     # type-check all packages
corepack pnpm -r test          # run all tests
```

---

## 3. Shared types — `packages/shared`

**What:** One file, `src/index.ts`, that defines the API's "language". The Worker, the Chrome extension and the mobile app all import it, so they can't drift apart.

**Contents:**
- `EXPIRY_OPTIONS`: `15m`, `1h`, `24h`, `7d`, `30d`, `never`. `EXPIRY_DURATION_MS` maps each option to its length.
- `FileRecord`: what an app sees for a file: id, name, mimeType, sizeBytes, status, createdAt, expiresAt, uploadedAt.
- The request and response shape of every endpoint (`CreateUploadRequest`, `ListFilesResponse`, …).
- `ERROR_CODES`: every error the API can return (see [§6.9](#69-errors)).

**How:** Plain TypeScript types plus `as const` arrays, so each list exists both as runtime values (for validation) and as types.

---

## 4. Validation rules — `packages/validation`

**What:** Rules for what counts as a valid upload. The Worker enforces them (the real check), and the apps reuse them to give instant feedback before uploading.

**Features:**

| Rule | Detail |
|---|---|
| Free-tier limits (`LIMITS`) | 100 MB per file, 1 GB total per user, 100 active files, 10 devices, 255-character names, 64-character device names. They're kept low on purpose until real storage costs are known. |
| File-name cleaning (`sanitizeFileName`) | Normalizes Unicode (NFC). Removes invisible and right-to-left override characters, which can disguise a name: `invoice‮fdp.exe` displays as `invoiceexe.pdf`. Replaces `/`, `\` and control characters with `_`, so names can't be used for path tricks. Rejects absurdly long input before doing any work on it. Strips leading dots. Truncates long names but keeps the extension (`aaaa….jpeg`). Counts characters by code point, so emoji are never cut in half. |
| MIME type cleaning (`normalizeMimeType`) | Lowercases the type and drops `; charset=…`. Anything malformed becomes `application/octet-stream`, which also blocks header-injection tricks like `text/html\r\nX-Evil: 1`. |
| Safe preview check (`isInlinePreviewable`) | Only images, video, audio, PDF and plain text/CSV/Markdown/JSON can be shown in the browser. **HTML, SVG, XML and JavaScript are always downloaded, never rendered**, because they can run scripts. |
| Expiry (`computeExpiresAt`) | Turns an option like `1h` into an exact time; `never` gives `null`. |
| Request validators | `validateCreateUpload` and `validateRegisterDevice` check every field's type and range and return either a clean value or an error code. |

**Tests:** `packages/validation/test/validation.test.ts`, 40 tests covering edge cases such as the exact size limit, emoji names, path traversal, disguised names and bad MIME types.

---

## 5. Database — `supabase/migrations/20261212000000_init.sql`

**What:** The Postgres schema. A migration is a SQL file that Supabase runs once to set up the tables.

### 5.1 Tables

| Table | What it stores |
|---|---|
| `profiles` | One row per user (`plan` = `free` for now). Created **automatically** at sign-up by a trigger on `auth.users`. |
| `files` | One row per file: owner, R2 key, name, MIME type, size, status, created/expires/uploaded times. **No file contents.** Status is `pending` (upload link issued), `ready` (in the inbox) or `deleted`. `deleted` is an internal tombstone, explained in [§6.8](#68-deleting-delete-v1filesid). |
| `devices` | Each browser or phone the user registers: name, platform (`chrome`/`ios`/`android`), last seen. |

Constraints in the database repeat the important rules (name length, positive size, expiry after creation), so bad data can't get in even through a bug.

### 5.2 Security: who can do what

This is enforced by Postgres itself, not just by the app:

- **Row Level Security (RLS)** is on for every table. A signed-in user can **read only their own rows** (`auth.uid() = owner_id`).
- **Apps get exactly one right: `SELECT`.** Supabase grants everything by default, so the migration revokes it all and grants back only `SELECT`. Logged-out visitors (`anon`) get nothing. Every change goes through the Worker, which uses the server-only secret key and checks ownership itself.
- The database functions below can **only be called by the Worker**: `execute` is revoked from everyone else. Otherwise a user could call `create_pending_file` directly and claim to be someone else.
- **Realtime is deliberately off for now.** Supabase Realtime doesn't apply RLS to DELETE events, so turning it on for `files` would tell every user the ids of other users' deleted files. Live sync (Phase 6) will use a private channel per user instead.

### 5.3 Functions (only the Worker calls these)

| Function | What it does | How |
|---|---|---|
| `create_pending_file` | Checks quota and creates the file row **in one atomic step**. | Takes a per-user lock (`pg_advisory_xact_lock`), so two uploads at the same moment can't both pass the quota check. Expired files don't count toward quota; tombstones do, until cleanup removes them. Raises `QUOTA_FILES_EXCEEDED` or `QUOTA_BYTES_EXCEEDED`. |
| `list_files` | Returns one page of the inbox: ready, unexpired files, newest first. | Keyset pagination ("give me rows older than this one"). This stays fast however many files there are, unlike `OFFSET`. |
| `files_due_for_cleanup` | Lists what the cleanup job should delete. | Expired files, plus `pending` uploads and `deleted` tombstones more than 30 minutes old. |
| `delete_files` | Deletes a batch of rows by id (cleanup). | The ids go in the request body. The first version put 500 ids in the URL (~20 KB), which gateways can reject, and that would have stalled cleanup forever. |
| `register_device` | Adds a device, or updates its name and last-seen time. | `insert … on conflict`. Returns nothing if the device id belongs to a different user, so ids can't be taken over. Raises `DEVICE_LIMIT_EXCEEDED` past 10 devices per user. |

### 5.4 Indexes

- `(owner_id, created_at desc, id desc)` makes the inbox listing fast.
- A partial index on `expires_at` makes the cleanup query fast.
- A partial index on pending rows makes it fast to find abandoned uploads.

### 5.5 How it's tested

`backend/workers/test/migration.test.ts` runs **the real migration file** on [PGlite](https://pglite.dev), a full Postgres compiled to WebAssembly that runs inside the test process with no Docker. A small stub sets up what Supabase normally provides: the `auth` schema, the `anon`/`authenticated`/`service_role` roles and the Realtime publication. 20 tests cover:
- profile auto-creation
- quota limits, including expired files not counting and tombstones counting
- pagination order, including rows with **identical microsecond timestamps** (no row skipped or repeated)
- the page-size limit
- cleanup selection, including tombstones
- the bulk delete
- the device limit and takeover prevention
- **permissions:**
  - the only grant signed-in users have is SELECT
  - `files` is not in the Realtime publication
  - user A can't see user B's files, and can't insert, update, delete or call Worker-only functions

---

## 6. The API — `backend/workers`

### 6.1 Structure

| File | Role |
|---|---|
| `src/index.ts` | Entry point. Wires up the real services and exports `fetch` (HTTP) and `scheduled` (cron). |
| `src/app.ts` | All the HTTP routes (Hono). |
| `src/auth.ts` | Supabase token verification. |
| `src/db.ts` | Database access through supabase-js. |
| `src/storage.ts` | R2 presigned URLs and R2 HEAD/DELETE. |
| `src/cleanup.ts` | The expiry cleanup job. |
| `src/ports.ts` | Small interfaces (`TokenVerifier`, `FileRepo`, `ObjectStore`) for the three outside services. |
| `src/errors.ts` | `ApiError`, which maps each error code to an HTTP status. |
| `src/env.ts` | Types for the config and secrets. |
| `wrangler.jsonc` | Cloudflare config: R2 binding, rate limiter, cron schedule, variables. |

**Why the interfaces in `ports.ts`?** The route logic depends on interfaces, not on Supabase or R2 directly. In tests, in-memory fakes (`test/fakes.ts`) stand in for them, so every route is tested quickly and offline. In production, `index.ts` plugs in the real implementations.

### 6.2 Login check (every `/v1` route)

**What:** Every request must carry `Authorization: Bearer <Supabase access token>`.

**How (`src/auth.ts`):**
1. Supabase signs each user's access token with a private key and publishes the matching public keys at `https://<project>.supabase.co/auth/v1/.well-known/jwks.json` (the JWKS).
2. The Worker verifies the token's signature **locally** with `jose` against those public keys. jose fetches the JWKS once and caches it, refetching only when Supabase rotates keys. So there's **no call to Supabase per request**.
3. It also checks:
   - issuer: it must be your project
   - audience: `authenticated`
   - algorithm: ES256 or RS256 only, so the `alg: none` trick is blocked
   - expiry
   - `role = authenticated`, and the user isn't anonymous
4. Only problems with the token itself (bad signature, expired, wrong issuer, and so on) return 401. If Supabase's key endpoint is down or returns garbage, the Worker returns a 500. A 401 would make every app sign its user out during a Supabase hiccup.

> Requires **asymmetric JWT signing keys** to be enabled in Supabase (see Setup).

### 6.3 Rate limiting

After the login check, each user is allowed **120 requests per minute** (per Cloudflare location). This uses the Workers [Rate Limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/), configured in `wrangler.jsonc`. Going over the limit returns `429 RATE_LIMITED`. If the binding is missing from a deploy, every request fails rather than silently running with no limit.

**Body size limit:** request bodies over 16 KB are rejected before they're read. Every legitimate request is a few hundred bytes; the file bytes themselves go to R2.

### 6.4 CORS

Browsers only let the Chrome extension call the API if the API allows its origin. `ALLOWED_ORIGINS` in `wrangler.jsonc` lists allowed origins, such as `chrome-extension://<extension-id>`. Other websites are refused. The mobile app isn't a browser, so CORS doesn't apply to it.

### 6.5 Uploading a file (two steps)

**Step 1: `POST /v1/files`**
```json
{ "name": "shot.png", "mimeType": "image/png", "sizeBytes": 48213, "expiry": "1h" }
```
1. Validates the body with the shared rules.
2. Calls `create_pending_file`, which checks quota and creates a `pending` row atomically.
3. Builds a **presigned PUT URL** for R2, valid for **15 minutes**, and tied to the exact declared size and type.
4. Returns `201` with `{ file, uploadUrl, uploadHeaders, uploadUrlExpiresAt }`.

**The app then uploads directly to R2:** `PUT uploadUrl` with the file as the body and `uploadHeaders` (the `Content-Type`).

**Step 2: `POST /v1/files/:id/complete`**
1. Checks that the file belongs to this user.
2. Refuses with `410` if more than 20 minutes have passed since step 1. That's comfortably after the upload link dies (15 min) and before cleanup removes abandoned uploads (30 min), so cleanup can never delete a file that `/complete` has just confirmed.
3. Asks R2 whether the object exists (`HEAD`) and how big it is.
4. If it's missing: `409 UPLOAD_INCOMPLETE`, and the app can retry.
5. If the size doesn't match what was declared, the object is deleted, the row becomes a tombstone, and the API returns `400 SIZE_MISMATCH`. This is a second line of defence; the signed size (below) should already stop it.
6. Otherwise the file is marked `ready` and now appears in the inbox. Calling `complete` twice is harmless.

**How the signed URL works (`src/storage.ts`):** R2 accepts the S3 protocol, so the Worker signs URLs with AWS Signature V4 (`aws4fetch`) using an R2 API token. The signature covers:
- the method and object path
- the expiry time
- the **`Content-Type`** header, so an app can't approve an upload as `image/png` and then send it as `text/html`
- the **`Content-Length`** header, so R2 accepts **exactly** the number of bytes charged to the user's quota. Without this, someone could declare 1 byte, finish the upload, then overwrite it with gigabytes through the same link.

aws4fetch normally leaves both headers out, so they're turned on deliberately (`allHeaders`). Changing any signed value, or using the URL after it expires, makes R2 reject the request. Apps don't set `Content-Length` themselves; browsers and React Native set it from the file automatically.

**Object keys** are `<userId>/<fileId>`, generated by the database, never taken from the file name.

### 6.6 Listing the inbox: `GET /v1/files?limit=50&cursor=…`

- Returns `{ files, nextCursor }`, newest first. Only the user's own `ready`, unexpired files are included.
- `limit` is 1–100 (default 50).
- `nextCursor` is an opaque token. Pass it back to get the next page; it's `null` on the last page.
- **How:** The Worker asks the database for `limit + 1` rows; if the extra row comes back, there's another page. The cursor holds the last row's exact timestamp, at Postgres's microsecond precision, plus its id. JavaScript dates only keep milliseconds, which would cause skipped or repeated files.

### 6.7 Previewing / downloading: `GET /v1/files/:id/url?disposition=inline|attachment`

- Returns `{ url, disposition, expiresAt }`: a **presigned GET URL valid for 5 minutes**, or less if the file expires sooner. A link never outlives its file.
- `inline` lets the browser or app show the file. `attachment` makes it download.
- **Safety:** risky types (HTML, SVG, JavaScript, unknown types) are always served as `attachment`, even if `inline` was asked for.
- The URL also tells R2 which `Content-Type` and `Content-Disposition` to answer with, so the download keeps the original file name. A plain-ASCII fallback is included for old clients, alongside the exact name with emoji or accents.
- Files that are expired (`410`), still uploading (`409`) or not the user's (`404`) are refused.

### 6.8 Deleting: `DELETE /v1/files/:id`

Deletes the R2 object **first**, then deals with the row, and returns `204`.
- **Why this order:** if the row step fails, the user just tries again; deleting an R2 object that's already gone still succeeds. The other order could leave bytes in R2 that nothing points to, paid for forever.
- **Tombstones:** if the file was created less than ~16 minutes ago, its upload link might still work. Deleting the row then would let someone re-upload through the old link and create bytes that no row tracks, which cleanup would never find and quota would never count. So instead the row is marked `deleted`:
  - it's hidden everywhere (404)
  - it still counts toward quota
  - cleanup removes the R2 key **and** the row after 30 minutes, catching any re-upload

  Older files are deleted outright.

### 6.9 Errors

Every error looks like `{ "error": { "code": "…", "message": "…" } }`.

| Code | HTTP | When |
|---|---|---|
| `UNAUTHORIZED` | 401 | Missing, invalid or expired token |
| `INVALID_REQUEST` | 400 | Bad body, bad query parameter, bad cursor |
| `FILE_TOO_LARGE` | 413 | Over 100 MB |
| `QUOTA_BYTES_EXCEEDED` / `QUOTA_FILES_EXCEEDED` | 409 | Storage or file-count limit reached |
| `NOT_FOUND` | 404 | No such file, or it belongs to someone else (deliberately indistinguishable) |
| `FILE_EXPIRED` | 410 | Past its expiry time |
| `UPLOAD_INCOMPLETE` | 409 | Bytes not in R2 yet |
| `SIZE_MISMATCH` | 400 | Uploaded size ≠ declared size |
| `RATE_LIMITED` | 429 | Too many requests |
| `INTERNAL` | 500 | Anything unexpected. Details are logged, never sent to the app. |

### 6.10 Devices: `POST /v1/devices`

```json
{ "id": "<uuid the app generates once and stores>", "name": "Work MacBook", "platform": "chrome" }
```
Registers the device, or updates its name and last-seen time if it already exists. Device ids can't be taken over from another account. Each user can have up to 10 devices.

### 6.11 Health check: `GET /health`

Returns `{ "ok": true }` and needs no login, for uptime checks.

---

## 7. Automatic cleanup (expiry) — `src/cleanup.ts`

**What:** Expired files are **actually deleted** from R2 and the database, not just hidden.

**How:**
- A **Cron Trigger** in `wrangler.jsonc` (`*/5 * * * *`) runs the Worker's `scheduled` handler every 5 minutes.
- Each run:
  1. asks the database for up to 500 rows due for cleanup: expired files, plus unfinished uploads and tombstones over 30 minutes old
  2. deletes those objects from R2 in one call (R2 allows up to 1000 keys per call)
  3. deletes the rows through `delete_files`, with the ids in the request body
  4. repeats, up to 20 batches (10,000 files) per run, so one run never hits Worker time limits
- **Reliability:** a row is only deleted after its R2 object is gone, and deleting a missing object counts as success. If anything fails, the run stops and logs the error, and the next run 5 minutes later picks up the same rows. Nothing gets stuck.
- Until cleanup runs, expired files are already hidden from the inbox and refused by the URL endpoint, so a file is never reachable after its expiry time.

**Tests:** `test/cleanup.test.ts` covers expired versus unexpired versus never-expiring files, abandoned uploads, multiple batches, the per-run cap, and recovery after an R2 failure or a database failure.

---

## 8. Tests

| Suite | Count | What it covers |
|---|---|---|
| `packages/validation/test` | 40 | All validation rules |
| `backend/workers/test/migration.test.ts` | 20 | The real SQL on PGlite: quotas, tombstones, µs-tie pagination, cleanup, devices, RLS, grants |
| `backend/workers/test/app.test.ts` | 40 | Every route through Hono with fake services: auth, CORS, rate limit, body limit, upload flow and deadline, tombstones and re-upload, listing and pagination, signed-URL lifetime, delete, devices |
| `backend/workers/test/auth-storage.test.ts` | 12 | Real JWT signing and verification (wrong key, expired, wrong issuer or audience, anonymous, `alg: none`, key endpoint down) and real SigV4 presigning, including the signed size |
| `backend/workers/test/db.test.ts` | 6 | The exact HTTP requests supabase-js sends (bulk delete in the body, filters, interval argument) and how database errors are mapped |
| `backend/workers/test/cleanup.test.ts` | 5 | Cleanup job behavior and failure recovery |

Run them:
```bash
cd packages/validation && npx vitest run
cd backend/workers && npx vitest run && npx tsc -p . && npx tsc -p test
```

### 8.1 Live end-to-end test — `backend/workers/scripts/e2e.mjs`

This runs against a real Worker, the real Supabase project and the real R2 bucket:
```bash
cd backend/workers
npx wrangler dev                      # in one terminal, then:
corepack pnpm e2e                     # local Worker on :8787
API_BASE=https://quickdrop-api.neelamronith29.workers.dev corepack pnpm e2e   # deployed Worker
```
- It reads secrets from `.dev.vars` and never prints them.
- It creates a throwaway, pre-confirmed user through the Supabase admin API (no email is sent) and deletes that user at the end, even if a check fails.

The 32 checks:
- **Sign-up and sign-in:** the sign-up trigger makes a profile; tokens are ES256.
- **Auth:** 401 without a token or with a bad one.
- **Database lockdown:** a signed-in client cannot write to tables or call Worker functions directly.
- **Upload flow:** pending → complete fails before upload → PUT → ready → listed.
- **R2 enforces the signature:** an upload that is larger, smaller or a different type than declared gets **403 from R2 itself**, and so does a tampered download URL.
- **Downloads:** the preview returns the exact bytes with the right type and UTF-8 filename; attachment mode works; HTML is forced to download.
- **Devices:** registration works.
- **Delete:** the file disappears, the old URLs stop working, a tombstone row stays, and nothing is left in R2.

Results on 2026-12-12: **32/32 passed against `wrangler dev`, and 32/32 against the deployed Worker.**

The cleanup cron was also checked on the deployed Worker with `wrangler tail`: it ran every 5 minutes with outcome `ok`, logged `cleanup ok`, and raised no exceptions.

The Chrome extension's own real-browser test (25 checks, against this live backend) is in [EXTENSION.md](EXTENSION.md) §8.2.

---

## 9. Known limitations / next steps

- **Account deletion:** deleting a user in Supabase deletes their rows, but not their R2 objects. An account-deletion endpoint that removes R2 objects first is still to do.
- **Orphan sweep:** cleanup works from database rows. Bytes with no row (for example after a user is deleted in the Supabase dashboard) aren't found yet. A future job could list the bucket and delete keys that have no row.
- **Live sync:** Realtime is off for now (see §5.2). It will be built with per-user private channels in Phase 6.
- **Revoked sessions:** tokens are checked locally, so a token stays valid until it expires (Supabase default: 1 hour) even after sign-out. Keep the token lifetime short.
- **File serving domain:** previews are served from R2's shared `*.r2.cloudflarestorage.com` domain. A dedicated custom domain for user content is better long-term.
- **Thumbnails:** not built yet. The plan is for apps to create small thumbnails on the device and upload them alongside the file, which avoids paid image processing.
- **Sharing links, paid plans, Google/Apple sign-in:** later phases.
- **Cleanup alerts:** failures are only logged (visible in Cloudflare's Workers logs). No alerting yet.

---

## 10. Independent review and what was fixed

After the first version, two independent reviewers (correctness and security) went through the whole backend. Everything they found was fixed, with a test for each fix:

| Finding | Severity | Fix |
|---|---|---|
| Upload links weren't tied to a size, and still worked after delete or `/complete`. Someone could store unlimited, uncounted data. | High | Size is signed into the link (§6.5); recent deletes become tombstones (§6.8) |
| Cleanup's bulk delete built a ~20 KB URL, which could stall cleanup forever once ~200 files were due | High | `delete_files` RPC, ids in the body (§5.3) |
| A Supabase key-endpoint outage returned 401, signing everyone out | Medium | Only token errors are 401 (§6.2) |
| Realtime would have leaked other users' deleted-file ids | Medium | Realtime off until per-user channels exist (§5.2) |
| `limit=100` could never return a next page | Medium | Database no longer clamps below the API's limit |
| `/complete` could race cleanup and confirm a file that was then deleted | Medium | 20-minute `/complete` deadline vs 30-minute cleanup grace |
| Download links could outlive the file | Low | Link lifetime capped at time-to-expiry |
| A tampered cursor caused a 500 | Low | Strict timestamp check, 400 |
| No request-body limit; no device cap; rate limiter optional | Low | 16 KB limit; 10 devices; limiter required |
| Signed-in users had more table rights than needed | Low | Exactly `SELECT` |
| Disguised file names (`invoice‮fdp.exe`) | Low | Invisible and bidi characters removed |
| Local dev couldn't complete uploads | Low | R2 binding uses the real bucket in `wrangler dev` |

---

## 11. Setup: what you need to do

### A. Supabase ✅ done (2026-12-12)

| Value | |
|---|---|
| Project | `QuickDrop` (ref `frhlfisnyxmbtplbthra`, us-east-1, free plan) |
| Project URL | `https://frhlfisnyxmbtplbthra.supabase.co` (in `wrangler.jsonc`) |
| Publishable key | `sb_publishable_sp-QC-Noi3q-EezB7fELsg_VS0RB638`. Safe to ship in the apps; it only identifies the project, and RLS does the protecting. |
| JWT signing | ES256 (asymmetric). The current key is `ab8e6686…`. |
| Auth | Email enabled, **Confirm email** on, anonymous sign-ins off |
| Migration | `20261212000000_init.sql` applied by hand in the SQL Editor |

**How it was set up and checked:**
- The JWT signing keys and auth settings were already correct for a new project, so nothing was changed there.
- The migration was typed into the SQL Editor. The editor auto-indented the lines, so before running it I compared it to the file with leading whitespace removed from every line: the two matched exactly (SQL ignores indentation).
- After running, queries confirmed:
  - row-level security is on for all 3 tables, each with an owner-only SELECT policy
  - signed-in users have only `SELECT`, and logged-out visitors have nothing
  - the 5 Worker functions can only be executed by `service_role`
  - the sign-up trigger exists
  - nothing is in the Realtime publication
- A logged-out probe against the live REST API with the publishable key got `permission denied` for every table read and write and for every Worker function.

**Future migrations:** the project is linked to the GitHub repo, but **"Deploy to production" is off**, so pushing to `main` doesn't change the database. New migration files must be applied deliberately; how is still to be decided (SQL Editor, or `supabase db push` from the CLI).

The original setup steps, kept for reference:
1. Create a project at [supabase.com](https://supabase.com) (the free tier is fine).
2. **Project Settings → JWT Keys:** make sure **asymmetric signing keys** (ECC P-256 / ES256) are in use. If the project still uses the legacy shared secret, migrate to the new signing keys. The Worker only accepts asymmetrically signed tokens.
3. **Authentication → Providers:** make sure Email is enabled, and turn on **Confirm email**. Every account gets free storage, so unconfirmed throwaway sign-ups would multiply costs.
4. Run the migration. The easiest way is to paste `supabase/migrations/20261212000000_init.sql` into **SQL Editor** and run it.
5. Send me:
   - **Project URL** (`https://xxxx.supabase.co`): not secret
   - **Publishable key** (`sb_publishable_…`): not secret; the apps use it for login

### B. Cloudflare ✅ done (2026-12-12)

| Value | |
|---|---|
| Account ID | `74ae695f30f44861847e2ddea3934719` (in `wrangler.jsonc`, not secret) |
| R2 bucket | `quickdrop-files`, location hint ENAM (near Supabase us-east-1), Standard storage class |
| R2 API token | `quickdrop-worker`, an Account API token with **Object Read & Write** on `quickdrop-files` only. It gives the Worker the keys it signs upload/download URLs with. |
| Worker | `quickdrop-api` at **https://quickdrop-api.neelamronith29.workers.dev** |
| Cron | `*/5 * * * *` (cleanup) |
| Secrets | `SUPABASE_SECRET_KEY`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` are stored as Worker secrets |

**How it was set up:**
- `wrangler login` (OAuth in the browser) → `wrangler r2 bucket create quickdrop-files --location enam`.
- The R2 token was created in the dashboard. You copied its keys and the Supabase secret key into `backend/workers/.dev.vars` (git-ignored); I never saw the values.
- Opening Workers & Pages registered the account's `workers.dev` subdomain. `wrangler dev` needs it because the R2 binding is `remote: true`.
- Deployed with `wrangler deploy --secrets-file .dev.vars`, which uploads the secrets in the same step straight from the file.
- Verified with the live end-to-end test (§8.1).

### C. Changing a secret later
1. Edit `backend/workers/.dev.vars`.
2. Run `npx wrangler deploy --secrets-file .dev.vars` from `backend/workers` (or `npx wrangler secret put NAME`, which prompts for the value).
3. Never paste secrets into chat or commit them.

To rotate the R2 keys, use **R2 → API Tokens → ⋯ → Roll** on `quickdrop-worker`, then do the steps above.

### D. CORS for the Chrome extension ✅ done (2026-12-12)
- **API:** `ALLOWED_ORIGINS` in `wrangler.jsonc` is set to `chrome-extension://mnognblemdohipiboopjpbiodihcnlnj`. The extension's manifest `key` pins that ID; see [EXTENSION.md](EXTENSION.md) §3.
- **R2 bucket:** CORS rules are in `backend/workers/r2-cors.json` (GET/PUT/HEAD from that origin, header `content-type`), applied with `npx wrangler r2 bucket cors set quickdrop-files --file r2-cors.json`.
- **Checked live:** the extension's origin gets the CORS headers; other origins get none from the API and a 403 from R2. Native mobile apps send no `Origin` and don't need CORS.
- **When publishing to the Chrome Web Store:** add the store's extension ID to both.

### E. Still to do
- **How future migrations get applied:** SQL Editor or `supabase db push`, to be decided.
- **Supabase Auth Site URL:** still the default `http://localhost:3000`, so the confirmation email's link lands on an error page after confirming. It needs a real "Email confirmed" page.
