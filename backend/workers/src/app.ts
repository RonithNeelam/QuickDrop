import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import type {
  CompleteUploadResponse,
  CreateUploadResponse,
  FileRecord,
  FileUrlResponse,
  ListFilesResponse,
  UrlDisposition,
} from '@quickdrop/shared';
import {
  LIMITS,
  computeExpiresAt,
  isInlinePreviewable,
  isUuid,
  validateCreateUpload,
  validateRegisterDevice,
} from '@quickdrop/validation';
import type { Env } from './env.ts';
import { ApiError } from './errors.ts';
import type { AuthUser, FileRow, ListCursor, Services } from './ports.ts';

export const UPLOAD_URL_TTL_SECONDS = 15 * 60;
export const DOWNLOAD_URL_TTL_SECONDS = 5 * 60;
/** After this, a presigned upload URL is certainly dead (TTL plus clock-skew margin). */
const UPLOAD_URL_DEAD_AFTER_MS = (UPLOAD_URL_TTL_SECONDS + 60) * 1000;
/**
 * /complete is refused this long after creation. It must stay well below the
 * cleanup job's pending grace period, so cleanup never deletes a file that
 * /complete has just reported as ready.
 */
export const COMPLETE_DEADLINE_MS = 20 * 60 * 1000;
/** JSON bodies are tiny; reject anything bigger before parsing it. */
const MAX_BODY_BYTES = 16 * 1024;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;

type AppEnv = { Bindings: Env; Variables: { svc: Services; user: AuthUser } };

export function toFileRecord(row: FileRow): FileRecord {
  if (row.status === 'deleted') throw new Error('tombstoned rows are never returned to clients');
  return {
    id: row.id,
    name: row.name,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    status: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    uploadedAt: row.uploaded_at,
  };
}

function isExpired(row: FileRow, now: Date): boolean {
  return row.expires_at !== null && new Date(row.expires_at).getTime() <= now.getTime();
}

/** Whether someone could still PUT to this file's R2 key with its upload URL. */
function uploadUrlMayBeLive(row: FileRow, now: Date): boolean {
  return now.getTime() < Date.parse(row.created_at) + UPLOAD_URL_DEAD_AFTER_MS;
}

/**
 * Removes a file's bytes. If its upload URL might still work, the row is kept as
 * a `deleted` tombstone (still counting toward quota) so that a re-upload through
 * the old URL can't create bytes nobody tracks; cleanup removes the key and row
 * once the URL is dead. Otherwise the row is deleted right away.
 * R2 first, then the row: if the row step fails, a retry is harmless, whereas the
 * reverse order could orphan bytes forever.
 */
async function removeFile(svc: Services, row: FileRow): Promise<void> {
  await svc.store.delete([row.r2_key]);
  if (uploadUrlMayBeLive(row, svc.now())) await svc.files.tombstone(row.owner_id, row.id);
  else await svc.files.deleteOwned(row.owner_id, row.id);
}

/** Looks up a file the user can see; tombstoned rows count as missing. */
async function getVisible(svc: Services, ownerId: string, id: string): Promise<FileRow> {
  const row = await svc.files.getOwned(ownerId, id);
  if (!row || row.status === 'deleted') throw new ApiError('NOT_FOUND', 'File not found');
  return row;
}

// Cursor = the (created_at, id) of the last row, base64url JSON. created_at is
// kept as Postgres's exact string; a JS Date would drop microseconds and break
// keyset ordering.
export function encodeCursor(c: ListCursor): string {
  return btoa(JSON.stringify([c.createdAt, c.id])).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Strict ISO-8601 as PostgREST emits it. Date.parse alone accepts strings
// Postgres rejects (e.g. "1"), which would surface as a 500 instead of a 400.
const PG_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;

export function decodeCursor(raw: string): ListCursor {
  try {
    const json = atob(raw.replace(/-/g, '+').replace(/_/g, '/'));
    const v: unknown = JSON.parse(json);
    if (Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && PG_TIMESTAMP_RE.test(v[0]) && isUuid(v[1])) {
      return { createdAt: v[0], id: v[1] };
    }
  } catch {
    // fall through
  }
  throw new ApiError('INVALID_REQUEST', 'Invalid cursor');
}

/** RFC 6266 header with an ASCII fallback and the exact UTF-8 name. */
export function contentDisposition(type: UrlDisposition, name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const utf8 = encodeURIComponent(name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${type}; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

async function readJson(c: Context): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    throw new ApiError('INVALID_REQUEST', 'Body must be valid JSON');
  }
}

function fileIdParam(c: Context): string {
  const id = c.req.param('id');
  if (!isUuid(id)) throw new ApiError('NOT_FOUND', 'File not found');
  return id.toLowerCase();
}

/**
 * Builds the HTTP API. `makeServices` is injected so tests can swap Supabase,
 * R2 and JWT verification for fakes.
 */
export function createApp(makeServices: (env: Env) => Services) {
  const app = new Hono<AppEnv>();

  app.onError((err, c) => {
    if (err instanceof ApiError) return c.json(err.toBody(), err.status as 400);
    console.error('unhandled', err);
    return c.json(new ApiError('INTERNAL', 'Something went wrong').toBody(), 500);
  });
  app.notFound((c) => c.json(new ApiError('NOT_FOUND', 'Route not found').toBody(), 404));

  // Browsers (the Chrome extension) need CORS; native mobile requests send no Origin.
  app.use(
    '*',
    cors({
      origin: (origin, c) => {
        const allowed = (c.env as Env).ALLOWED_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean);
        return allowed.includes(origin) ? origin : null;
      },
      allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
      allowHeaders: ['authorization', 'content-type'],
      maxAge: 600,
    }),
  );

  app.get('/health', (c) => c.json({ ok: true }));

  app.use(
    '/v1/*',
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: () => {
        throw new ApiError('INVALID_REQUEST', 'Request body too large');
      },
    }),
  );

  // Everything under /v1 requires a signed-in user and is rate limited per user.
  app.use('/v1/*', async (c, next) => {
    const svc = makeServices(c.env);
    const header = c.req.header('authorization') ?? '';
    const match = /^Bearer\s+(\S+)$/i.exec(header);
    if (!match) throw new ApiError('UNAUTHORIZED', 'Missing bearer token');
    const user = await svc.auth.verify(match[1]!);

    // Fail closed: a deploy without the limiter must not silently run unlimited.
    if (!c.env.RATE_LIMITER) throw new Error('RATE_LIMITER binding is not configured');
    const { success } = await c.env.RATE_LIMITER.limit({ key: user.id });
    if (!success) throw new ApiError('RATE_LIMITED', 'Too many requests, slow down');

    c.set('svc', svc);
    c.set('user', user);
    await next();
  });

  // Step 1 of an upload: reserve quota, create a pending row, hand out a presigned PUT URL.
  app.post('/v1/files', async (c) => {
    const { svc, user } = { svc: c.get('svc'), user: c.get('user') };
    const parsed = validateCreateUpload(await readJson(c));
    if (!parsed.ok) throw new ApiError(parsed.code, parsed.message);
    const req = parsed.value;
    const now = svc.now();

    const row = await svc.files.createPending({
      ownerId: user.id,
      name: req.name,
      mimeType: req.mimeType,
      sizeBytes: req.sizeBytes,
      expiresAt: computeExpiresAt(req.expiry, now),
      maxTotalBytes: LIMITS.maxTotalBytes,
      maxActiveFiles: LIMITS.maxActiveFiles,
    });
    const upload = await svc.store.presignPut(row.r2_key, row.mime_type, row.size_bytes, UPLOAD_URL_TTL_SECONDS);

    const body: CreateUploadResponse = {
      file: toFileRecord(row),
      uploadUrl: upload.url,
      uploadHeaders: upload.headers,
      uploadUrlExpiresAt: new Date(now.getTime() + UPLOAD_URL_TTL_SECONDS * 1000).toISOString(),
    };
    return c.json(body, 201);
  });

  // Step 2: client says it finished the PUT. Verify the object really is in R2 with the declared size.
  app.post('/v1/files/:id/complete', async (c) => {
    const { svc, user } = { svc: c.get('svc'), user: c.get('user') };
    const id = fileIdParam(c);
    const row = await getVisible(svc, user.id, id);
    if (row.status === 'ready') return c.json({ file: toFileRecord(row) } satisfies CompleteUploadResponse);
    const now = svc.now();
    if (isExpired(row, now)) throw new ApiError('FILE_EXPIRED', 'File has expired');
    if (now.getTime() >= Date.parse(row.created_at) + COMPLETE_DEADLINE_MS) {
      throw new ApiError('FILE_EXPIRED', 'Upload window has closed; start a new upload');
    }

    const obj = await svc.store.head(row.r2_key);
    if (!obj) throw new ApiError('UPLOAD_INCOMPLETE', 'File has not been uploaded yet');
    if (obj.size !== row.size_bytes) {
      // Don't keep bytes that weren't paid for in quota. (Content-Length is
      // signed into the upload URL, so this is a second line of defence.)
      await removeFile(svc, row);
      throw new ApiError('SIZE_MISMATCH', `Uploaded ${obj.size} bytes but declared ${row.size_bytes}`);
    }

    const ready = await svc.files.markReady(user.id, id);
    if (!ready) {
      // Lost a race with another /complete call or a delete: report current state.
      const current = await svc.files.getOwned(user.id, id);
      if (current?.status === 'ready') return c.json({ file: toFileRecord(current) } satisfies CompleteUploadResponse);
      throw new ApiError('NOT_FOUND', 'File not found');
    }
    return c.json({ file: toFileRecord(ready) } satisfies CompleteUploadResponse);
  });

  app.get('/v1/files', async (c) => {
    const { svc, user } = { svc: c.get('svc'), user: c.get('user') };
    const limitRaw = c.req.query('limit');
    const limit = limitRaw === undefined ? DEFAULT_PAGE_SIZE : Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
      throw new ApiError('INVALID_REQUEST', `limit must be an integer from 1 to ${MAX_PAGE_SIZE}`);
    }
    const cursorRaw = c.req.query('cursor');
    const cursor = cursorRaw ? decodeCursor(cursorRaw) : null;

    // Fetch one extra row to know whether there's another page.
    const rows = await svc.files.listReady(user.id, limit + 1, cursor);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const body: ListFilesResponse = {
      files: page.map(toFileRecord),
      nextCursor: rows.length > limit && last ? encodeCursor({ createdAt: last.created_at, id: last.id }) : null,
    };
    return c.json(body);
  });

  // Short-lived signed URL for previewing (inline) or downloading (attachment).
  app.get('/v1/files/:id/url', async (c) => {
    const { svc, user } = { svc: c.get('svc'), user: c.get('user') };
    const id = fileIdParam(c);
    const requested = c.req.query('disposition') ?? 'inline';
    if (requested !== 'inline' && requested !== 'attachment') {
      throw new ApiError('INVALID_REQUEST', 'disposition must be inline or attachment');
    }
    const row = await getVisible(svc, user.id, id);
    if (row.status !== 'ready') throw new ApiError('UPLOAD_INCOMPLETE', 'File upload has not finished');
    const now = svc.now();
    if (isExpired(row, now)) throw new ApiError('FILE_EXPIRED', 'File has expired');

    // Types that could run script in a browser are always downloaded, never rendered.
    const disposition: UrlDisposition = requested === 'inline' && isInlinePreviewable(row.mime_type) ? 'inline' : 'attachment';
    // The link must not outlive the file itself.
    const secondsLeft = row.expires_at === null ? Infinity : Math.floor((Date.parse(row.expires_at) - now.getTime()) / 1000);
    const ttlSeconds = Math.max(1, Math.min(DOWNLOAD_URL_TTL_SECONDS, secondsLeft));
    const url = await svc.store.presignGet(row.r2_key, {
      contentType: row.mime_type,
      contentDisposition: contentDisposition(disposition, row.name),
      ttlSeconds,
    });
    const body: FileUrlResponse = {
      url,
      disposition,
      expiresAt: new Date(now.getTime() + ttlSeconds * 1000).toISOString(),
    };
    return c.json(body);
  });

  app.delete('/v1/files/:id', async (c) => {
    const { svc, user } = { svc: c.get('svc'), user: c.get('user') };
    const row = await getVisible(svc, user.id, fileIdParam(c));
    await removeFile(svc, row);
    return c.body(null, 204);
  });

  app.post('/v1/devices', async (c) => {
    const { svc, user } = { svc: c.get('svc'), user: c.get('user') };
    const parsed = validateRegisterDevice(await readJson(c));
    if (!parsed.ok) throw new ApiError(parsed.code, parsed.message);
    const device = await svc.files.registerDevice(user.id, parsed.value);
    // Same response as a bad id so device ids can't be probed across accounts.
    if (!device) throw new ApiError('INVALID_REQUEST', 'Device id cannot be used');
    return c.json(device);
  });

  return app;
}
