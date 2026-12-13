# QuickDrop Backend — What Was Built and How It Works

This document explains every piece of the backend: **what** it is, **how** it was built, and **which technologies** it uses. It's updated as features are added.

- Code: `backend/workers` (API), `supabase/migrations` (database), `packages/shared` and `packages/validation` (shared code)
- Status: built and tested locally. **Not deployed yet**; that needs your accounts (see [Setup](#10-setup-what-you-need-to-do)).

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
| Free-tier limits (`LIMITS`) | 100 MB per file, 1 GB total per user, 100 active files, 255-character names, 64-character device names. They're kept low on purpose until real storage costs are known. |
| File-name cleaning (`sanitizeFileName`) | Normalizes Unicode (NFC). Replaces `/`, `\` and control characters with `_`, so names can't be used for path tricks. Strips leading dots. Truncates long names but keeps the extension (`aaaa….jpeg`). Counts characters by code point, so emoji are never cut in half. |
| MIME type cleaning (`normalizeMimeType`) | Lowercases the type and drops `; charset=…`. Anything malformed becomes `application/octet-stream`, which also blocks header-injection tricks like `text/html\r\nX-Evil: 1`. |
| Safe preview check (`isInlinePreviewable`) | Only images, video, audio, PDF and plain text/CSV/Markdown/JSON can be shown in the browser. **HTML, SVG, XML and JavaScript are always downloaded, never rendered**, because they can run scripts. |
| Expiry (`computeExpiresAt`) | Turns an option like `1h` into an exact time; `never` gives `null`. |
| Request validators | `validateCreateUpload` and `validateRegisterDevice` check every field's type and range and return either a clean value or an error code. |

**Tests:** `packages/validation/test/validation.test.ts`, 38 tests covering edge cases such as the exact size limit, emoji names, path traversal and bad MIME types.

---

## 5. Database — `supabase/migrations/20261212000000_init.sql`

**What:** The Postgres schema. A migration is a SQL file that Supabase runs once to set up the tables.

### 5.1 Tables

| Table | What it stores |
|---|---|
| `profiles` | One row per user (`plan` = `free` for now). Created **automatically** at sign-up by a trigger on `auth.users`. |
| `files` | One row per file: owner, R2 key, name, MIME type, size, status (`pending`/`ready`), created/expires/uploaded times. **No file contents.** |
| `devices` | Each browser or phone the user registers: name, platform (`chrome`/`ios`/`android`), last seen. |

Constraints in the database repeat the important rules (name length, positive size, expiry after creation), so bad data can't get in even through a bug.

### 5.2 Security: who can do what

This is enforced by Postgres itself, not just by the app:

- **Row Level Security (RLS)** is on for every table. A signed-in user can **read only their own rows** (`auth.uid() = owner_id`). The apps need this read access for Realtime sync later.
- **Apps cannot write anything directly.** All `insert`, `update` and `delete` rights are revoked from app users. Every change goes through the Worker, which uses the server-only secret key and checks ownership itself.
- The database functions below can **only be called by the Worker**: `execute` is revoked from everyone else. Otherwise a user could call `create_pending_file` directly and claim to be someone else.
- `files` is added to Supabase's Realtime publication, so open apps can be told about new or deleted files.

### 5.3 Functions (only the Worker calls these)

| Function | What it does | How |
|---|---|---|
| `create_pending_file` | Checks quota and creates the file row **in one atomic step**. | Takes a per-user lock (`pg_advisory_xact_lock`), so two uploads at the same moment can't both pass the quota check. Expired files don't count toward quota. Raises `QUOTA_FILES_EXCEEDED` or `QUOTA_BYTES_EXCEEDED`. |
| `list_files` | Returns one page of the inbox: ready, unexpired files, newest first. | Keyset pagination ("give me rows older than this one"). This stays fast however many files there are, unlike `OFFSET`. |
| `files_due_for_cleanup` | Lists what the cleanup job should delete. | Expired files, plus `pending` uploads more than 1 hour old that were never finished. |
| `register_device` | Adds a device, or updates its name and last-seen time. | A single `insert … on conflict` statement. Returns nothing if the device id belongs to a different user, so ids can't be taken over. |

### 5.4 Indexes

- `(owner_id, created_at desc, id desc)` makes the inbox listing fast.
- A partial index on `expires_at` makes the cleanup query fast.
- A partial index on pending rows makes it fast to find abandoned uploads.

### 5.5 How it's tested

`backend/workers/test/migration.test.ts` runs **the real migration file** on [PGlite](https://pglite.dev), a full Postgres compiled to WebAssembly that runs inside the test process with no Docker. A small stub sets up what Supabase normally provides: the `auth` schema, the `anon`/`authenticated`/`service_role` roles and the Realtime publication. 14 tests cover:
- profile auto-creation
- quota limits, including concurrent-safe accounting and expired files not counting
- pagination order
- cleanup selection
- device takeover prevention
- **RLS:** user A can't see user B's files, and can't insert, update, delete or call Worker-only functions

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
4. If the JWKS endpoint can't be reached, the Worker returns a 500, not a 401. A 401 would make apps think the user was logged out.

> Requires **asymmetric JWT signing keys** to be enabled in Supabase (see Setup).

### 6.3 Rate limiting

After the login check, each user is allowed **120 requests per minute** (per Cloudflare location). This uses the Workers [Rate Limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/), configured in `wrangler.jsonc`. Going over the limit returns `429 RATE_LIMITED`.

### 6.4 CORS

Browsers only let the Chrome extension call the API if the API allows its origin. `ALLOWED_ORIGINS` in `wrangler.jsonc` lists allowed origins, such as `chrome-extension://<extension-id>`. Other websites are refused. The mobile app isn't a browser, so CORS doesn't apply to it.

### 6.5 Uploading a file (two steps)

**Step 1: `POST /v1/files`**
```json
{ "name": "shot.png", "mimeType": "image/png", "sizeBytes": 48213, "expiry": "1h" }
```
1. Validates the body with the shared rules.
2. Calls `create_pending_file`, which checks quota and creates a `pending` row atomically.
3. Builds a **presigned PUT URL** for R2, valid for **15 minutes**.
4. Returns `201` with `{ file, uploadUrl, uploadHeaders, uploadUrlExpiresAt }`.

**The app then uploads directly to R2:** `PUT uploadUrl` with the file as the body and `uploadHeaders` (the `Content-Type`).

**Step 2: `POST /v1/files/:id/complete`**
1. Checks that the file belongs to this user.
2. Asks R2 whether the object exists (`HEAD`) and how big it is.
3. If it's missing: `409 UPLOAD_INCOMPLETE`, and the app can retry.
4. If the size doesn't match what was declared, the object **and** the row are deleted and the API returns `400 SIZE_MISMATCH`. This stops someone declaring 1 KB to pass the quota check and then uploading 5 GB.
5. Otherwise the file is marked `ready` and now appears in the inbox. Calling `complete` twice is harmless.

**How the signed URL works (`src/storage.ts`):** R2 accepts the S3 protocol, so the Worker signs URLs with AWS Signature V4 (`aws4fetch`) using an R2 API token. The signature covers the method, the object path, the expiry time and the `Content-Type` header. Changing any of them, or using the URL after it expires, makes R2 reject the request. Content-Type is included on purpose (aws4fetch normally leaves it out), so an app can't approve an upload as `image/png` and then send it as `text/html`.

**Object keys** are `<userId>/<fileId>`, generated by the database, never taken from the file name.

### 6.6 Listing the inbox: `GET /v1/files?limit=50&cursor=…`

- Returns `{ files, nextCursor }`, newest first. Only the user's own `ready`, unexpired files are included.
- `limit` is 1–100 (default 50).
- `nextCursor` is an opaque token. Pass it back to get the next page; it's `null` on the last page.
- **How:** The Worker asks the database for `limit + 1` rows; if the extra row comes back, there's another page. The cursor holds the last row's exact timestamp, at Postgres's microsecond precision, plus its id. JavaScript dates only keep milliseconds, which would cause skipped or repeated files.

### 6.7 Previewing / downloading: `GET /v1/files/:id/url?disposition=inline|attachment`

- Returns `{ url, disposition, expiresAt }`: a **presigned GET URL valid for 5 minutes**.
- `inline` lets the browser or app show the file. `attachment` makes it download.
- **Safety:** risky types (HTML, SVG, JavaScript, unknown types) are always served as `attachment`, even if `inline` was asked for.
- The URL also tells R2 which `Content-Type` and `Content-Disposition` to answer with, so the download keeps the original file name. A plain-ASCII fallback is included for old clients, alongside the exact name with emoji or accents.
- Files that are expired (`410`), still uploading (`409`) or not the user's (`404`) are refused.

### 6.8 Deleting: `DELETE /v1/files/:id`

Deletes the R2 object **first**, then the database row, and returns `204`.
**Why this order:** if the row delete fails, the user just tries again; deleting an R2 object that's already gone still succeeds. The other order could leave bytes in R2 that nothing points to, paid for forever.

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
Registers the device, or updates its name and last-seen time if it already exists. Device ids can't be taken over from another account.

### 6.11 Health check: `GET /health`

Returns `{ "ok": true }` and needs no login, for uptime checks.

---

## 7. Automatic cleanup (expiry) — `src/cleanup.ts`

**What:** Expired files are **actually deleted** from R2 and the database, not just hidden.

**How:**
- A **Cron Trigger** in `wrangler.jsonc` (`*/5 * * * *`) runs the Worker's `scheduled` handler every 5 minutes.
- Each run:
  1. asks the database for up to 500 rows due for cleanup (expired files, plus uploads started over 1 hour ago and never finished)
  2. deletes those objects from R2 in one call (R2 allows up to 1000 keys per call)
  3. deletes the rows
  4. repeats, up to 20 batches (10,000 files) per run, so one run never hits Worker time limits
- **Reliability:** a row is only deleted after its R2 object is gone, and deleting a missing object counts as success. If anything fails, the run stops and logs the error, and the next run 5 minutes later picks up the same rows. Nothing gets stuck.
- Until cleanup runs, expired files are already hidden from the inbox and refused by the URL endpoint, so a file is never reachable after its expiry time.

**Tests:** `test/cleanup.test.ts` covers expired versus unexpired versus never-expiring files, abandoned uploads, multiple batches, the per-run cap, and recovery after an R2 failure or a database failure.

---

## 8. Tests

| Suite | Count | What it covers |
|---|---|---|
| `packages/validation/test` | 38 | All validation rules |
| `backend/workers/test/migration.test.ts` | 14 | The real SQL on PGlite: quotas, pagination, cleanup, RLS, permissions |
| `backend/workers/test/app.test.ts` | 30 | Every route through Hono with fake services: auth, CORS, rate limit, upload flow, listing and pagination, signed URLs, delete, devices |
| `backend/workers/test/auth-storage.test.ts` | 11 | Real JWT signing and verification (wrong key, expired, wrong issuer or audience, anonymous, `alg: none`) and real SigV4 presigning |
| `backend/workers/test/cleanup.test.ts` | 5 | Cleanup job behavior and failure recovery |

Run them:
```bash
cd packages/validation && npx vitest run
cd backend/workers && npx vitest run && npx tsc -p . && npx tsc -p test
```

**Not tested yet (needs your accounts):** real calls to Supabase's REST API and to R2. These get checked once the project is deployed to a dev environment.

---

## 9. Known limitations / next steps

- **Account deletion:** deleting a user in Supabase deletes their rows, but not their R2 objects. An account-deletion endpoint that removes R2 objects first is still to do.
- **Upload size check happens after upload:** R2 accepts the bytes before `/complete` checks the size. Oversized uploads are deleted right away, and abandoned ones by cleanup within about an hour. A per-bucket R2 lifecycle rule (delete anything older than 31 days) is recommended as a backup.
- **Thumbnails:** not built yet. The plan is for apps to create small thumbnails on the device and upload them alongside the file, which avoids paid image processing.
- **Sharing links, paid plans, Google/Apple sign-in:** later phases.
- **Cleanup alerts:** failures are only logged (visible in Cloudflare's Workers logs). No alerting yet.

---

## 10. Setup: what you need to do

These steps need your accounts, so I can't do them for you.

### A. Supabase
1. Create a project at [supabase.com](https://supabase.com) (the free tier is fine).
2. **Project Settings → JWT Keys:** make sure **asymmetric signing keys** (ECC P-256 / ES256) are in use. If the project still uses the legacy shared secret, migrate to the new signing keys. The Worker only accepts asymmetrically signed tokens.
3. **Authentication → Providers:** make sure Email is enabled.
4. Run the migration. The easiest way is to paste `supabase/migrations/20261212000000_init.sql` into **SQL Editor** and run it.
5. Send me:
   - **Project URL** (`https://xxxx.supabase.co`): not secret
   - **Publishable key** (`sb_publishable_…`): not secret; the apps use it for login

### B. Cloudflare
1. Create an account at [dash.cloudflare.com](https://dash.cloudflare.com) and enable **R2**. It asks for a payment method even on the free tier.
2. Create a bucket named **`quickdrop-files`**.
3. **R2 → Manage API tokens:** create a token with **Object Read & Write** limited to that bucket.
4. Add a CORS rule to the bucket that allows `PUT` and `GET` from your extension's origin. I'll give you the exact rule once the extension has an id.
5. Send me your **Account ID**. It's not secret and appears on the R2 overview page.

### C. Secrets: don't paste these in chat
Put these in `backend/workers/.dev.vars` yourself (copy `.dev.vars.example`; git ignores the file):
```bash
SUPABASE_SECRET_KEY=sb_secret_...       # Supabase → Project Settings → API Keys → Secret key
R2_ACCESS_KEY_ID=...                    # from the R2 API token
R2_SECRET_ACCESS_KEY=...                # from the R2 API token
```
For the deployed Worker, run these yourself. Each one prompts for the value:
```bash
cd backend/workers
npx wrangler login
npx wrangler secret put SUPABASE_SECRET_KEY
npx wrangler secret put R2_ACCESS_KEY_ID
npx wrangler secret put R2_SECRET_ACCESS_KEY
```

### D. Then I can
- put your Supabase URL and Account ID in `wrangler.jsonc`
- run `wrangler dev` and do a real upload → list → preview → delete against your dev project
- deploy with `wrangler deploy` (with your OK)
