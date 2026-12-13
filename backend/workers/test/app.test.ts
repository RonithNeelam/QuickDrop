import { beforeEach, describe, expect, it } from 'vitest';
import { LIMITS } from '@quickdrop/validation';
import { contentDisposition, createApp, decodeCursor, encodeCursor } from '../src/app.ts';
import { runCleanup } from '../src/cleanup.ts';
import { ApiError } from '../src/errors.ts';
import { makeFakeServices, TEST_ENV, USER_A } from './fakes.ts';

let f: ReturnType<typeof makeFakeServices>;
let app: ReturnType<typeof createApp>;

beforeEach(() => {
  f = makeFakeServices();
  app = createApp(() => f.svc);
});

function call(method: string, path: string, opts: { token?: string | null; body?: unknown; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...opts.headers };
  const token = opts.token === undefined ? 'token-a' : opts.token;
  if (token) headers.authorization = `Bearer ${token}`;
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
  }
  return app.request(path, { method, headers, body }, TEST_ENV);
}

const upload = { name: 'shot.png', mimeType: 'image/png', sizeBytes: 100, expiry: '1h' };

/** Runs create → (simulated PUT to R2) → complete. */
async function uploadFile(over: Partial<typeof upload> = {}, token = 'token-a') {
  const res = await call('POST', '/v1/files', { body: { ...upload, ...over }, token });
  expect(res.status).toBe(201);
  const { file } = (await res.json()) as { file: { id: string; sizeBytes: number } };
  const row = f.files.rows.get(file.id)!;
  f.store.objects.set(row.r2_key, file.sizeBytes);
  const done = await call('POST', `/v1/files/${file.id}/complete`, { token });
  expect(done.status).toBe(200);
  return file.id;
}

async function errorCode(res: Response) {
  return ((await res.json()) as { error: { code: string } }).error.code;
}

describe('auth', () => {
  it('GET /health needs no token', async () => {
    expect((await call('GET', '/health', { token: null })).status).toBe(200);
  });

  it.each([null, 'bogus'])('rejects /v1 requests with token %j', async (token) => {
    const res = await call('GET', '/v1/files', { token });
    expect(res.status).toBe(401);
    expect(await errorCode(res)).toBe('UNAUTHORIZED');
  });

  it('returns 429 when the rate limiter says no', async () => {
    const env = { ...TEST_ENV, RATE_LIMITER: { limit: async () => ({ success: false }) } } as unknown as typeof TEST_ENV;
    const res = await app.request('/v1/files', { headers: { authorization: 'Bearer token-a' } }, env);
    expect(res.status).toBe(429);
  });

  it('fails closed when the rate limiter binding is missing', async () => {
    const env = { ...TEST_ENV, RATE_LIMITER: undefined } as unknown as typeof TEST_ENV;
    const res = await app.request('/v1/files', { headers: { authorization: 'Bearer token-a' } }, env);
    expect(res.status).toBe(500);
  });

  it('rejects oversized request bodies before parsing', async () => {
    const res = await call('POST', '/v1/files', { body: { ...upload, name: 'x'.repeat(20_000) } });
    expect(res.status).toBe(400);
    expect(((await res.json()) as any).error.message).toMatch(/too large/);
  });
});

describe('CORS', () => {
  it('allows configured origins only', async () => {
    const ok = await call('OPTIONS', '/v1/files', {
      token: null,
      headers: { origin: 'chrome-extension://abc', 'access-control-request-method': 'POST' },
    });
    expect(ok.headers.get('access-control-allow-origin')).toBe('chrome-extension://abc');

    const bad = await call('OPTIONS', '/v1/files', {
      token: null,
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' },
    });
    expect(bad.headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('POST /v1/files', () => {
  it('creates a pending file and returns a presigned upload URL', async () => {
    const res = await call('POST', '/v1/files', { body: upload });
    expect(res.status).toBe(201);
    const body = (await res.json()) as Record<string, any>;
    expect(body.file).toMatchObject({ name: 'shot.png', mimeType: 'image/png', sizeBytes: 100, status: 'pending' });
    expect(body.file.expiresAt).toBe('2026-06-01T13:00:00.000Z');
    expect(body.uploadUrl).toContain(`${USER_A}/${body.file.id}`);
    expect(body.uploadUrl).toContain('size=100'); // upload URL is bound to the declared size
    expect(body.uploadHeaders).toEqual({ 'content-type': 'image/png' });
  });

  it('rejects invalid JSON and invalid fields', async () => {
    expect(await errorCode(await call('POST', '/v1/files', { body: '{nope' }))).toBe('INVALID_REQUEST');
    expect(await errorCode(await call('POST', '/v1/files', { body: { ...upload, expiry: '3d' } }))).toBe('INVALID_REQUEST');
    const big = await call('POST', '/v1/files', { body: { ...upload, sizeBytes: LIMITS.maxFileSizeBytes + 1 } });
    expect(big.status).toBe(413);
  });

  it('maps quota errors to 409', async () => {
    f.svc.files.createPending = async () => {
      throw new ApiError('QUOTA_BYTES_EXCEEDED', 'full');
    };
    const res = await call('POST', '/v1/files', { body: upload });
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('QUOTA_BYTES_EXCEEDED');
  });
});

describe('POST /v1/files/:id/complete', () => {
  async function create() {
    const res = await call('POST', '/v1/files', { body: upload });
    return ((await res.json()) as { file: { id: string } }).file.id;
  }

  it('fails with UPLOAD_INCOMPLETE until the object exists', async () => {
    const id = await create();
    const res = await call('POST', `/v1/files/${id}/complete`);
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('UPLOAD_INCOMPLETE');
  });

  it('marks ready when sizes match, and is idempotent', async () => {
    const id = await uploadFile();
    const again = await call('POST', `/v1/files/${id}/complete`);
    expect(again.status).toBe(200);
    expect(((await again.json()) as any).file.status).toBe('ready');
  });

  it('deletes the object and tombstones the row on size mismatch', async () => {
    const id = await create();
    const key = f.files.rows.get(id)!.r2_key;
    f.store.objects.set(key, 999);
    const res = await call('POST', `/v1/files/${id}/complete`);
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('SIZE_MISMATCH');
    expect(f.store.objects.has(key)).toBe(false);
    // Upload URL is still live, so the row stays (counting toward quota) until cleanup.
    expect(f.files.rows.get(id)?.status).toBe('deleted');
    expect((await call('POST', `/v1/files/${id}/complete`)).status).toBe(404);
  });

  it('refuses /complete after the upload window closes', async () => {
    const id = await create();
    f.store.objects.set(f.files.rows.get(id)!.r2_key, 100);
    f.clock.t = new Date(f.clock.t.getTime() + 21 * 60 * 1000);
    const res = await call('POST', `/v1/files/${id}/complete`, {});
    expect(res.status).toBe(410);
  });

  it("returns 404 for another user's file and for non-UUID ids", async () => {
    const id = await create();
    expect((await call('POST', `/v1/files/${id}/complete`, { token: 'token-b' })).status).toBe(404);
    expect((await call('POST', '/v1/files/not-a-uuid/complete')).status).toBe(404);
  });

  it('rejects completing an expired upload', async () => {
    const id = (await (await call('POST', '/v1/files', { body: { ...upload, expiry: '15m' } })).json() as any).file.id;
    f.store.objects.set(f.files.rows.get(id)!.r2_key, 100);
    f.clock.t = new Date(f.clock.t.getTime() + 16 * 60 * 1000);
    expect(await errorCode(await call('POST', `/v1/files/${id}/complete`))).toBe('FILE_EXPIRED');
  });
});

describe('GET /v1/files', () => {
  it('lists only my ready files, newest first, with pagination', async () => {
    const a1 = await uploadFile({ name: 'a1' });
    const a2 = await uploadFile({ name: 'a2' });
    const a3 = await uploadFile({ name: 'a3' });
    await call('POST', '/v1/files', { body: upload }); // pending: hidden
    await uploadFile({ name: 'b1' }, 'token-b');

    const p1 = (await (await call('GET', '/v1/files?limit=2')).json()) as any;
    expect(p1.files.map((x: any) => x.id)).toEqual([a3, a2]);
    expect(p1.nextCursor).toBeTypeOf('string');

    const p2 = (await (await call('GET', `/v1/files?limit=2&cursor=${p1.nextCursor}`)).json()) as any;
    expect(p2.files.map((x: any) => x.id)).toEqual([a1]);
    expect(p2.nextCursor).toBeNull();
  });

  it.each(['0', '101', 'abc', '1.5'])('rejects limit=%s', async (limit) => {
    expect((await call('GET', `/v1/files?limit=${limit}`)).status).toBe(400);
  });

  it('returns a next page at the maximum page size', async () => {
    f.svc.files.listReady = async (_o, limit) =>
      Array.from({ length: limit }, (_, i) => ({ ...f.files.rows.values().next().value!, id: `${i}` }));
    await call('POST', '/v1/files', { body: upload }); // seed one row for the template
    const body = (await (await call('GET', '/v1/files?limit=100')).json()) as any;
    expect(body.files).toHaveLength(100);
    expect(body.nextCursor).not.toBeNull();
  });

  it.each([
    'garbage',
    encodeCursor({ createdAt: '1', id: USER_A }),
    encodeCursor({ createdAt: 'foo 5', id: USER_A }),
    encodeCursor({ createdAt: '2026-06-01T12:00:00Z', id: 'nope' }),
  ])('rejects malformed cursor %s', async (cursor) => {
    expect(await errorCode(await call('GET', `/v1/files?cursor=${cursor}`))).toBe('INVALID_REQUEST');
  });
});

describe('GET /v1/files/:id/url', () => {
  it('returns an inline URL for previewable types', async () => {
    const id = await uploadFile();
    const body = (await (await call('GET', `/v1/files/${id}/url`)).json()) as any;
    expect(body.disposition).toBe('inline');
    expect(decodeURIComponent(body.url)).toContain('inline; filename="shot.png"');
  });

  it('forces attachment for script-capable types even when inline is requested', async () => {
    const id = await uploadFile({ name: 'page.html', mimeType: 'text/html' });
    const body = (await (await call('GET', `/v1/files/${id}/url?disposition=inline`)).json()) as any;
    expect(body.disposition).toBe('attachment');
  });

  it('never issues a link that outlives the file', async () => {
    const id = await uploadFile({ expiry: '15m' });
    f.clock.t = new Date(f.clock.t.getTime() + 14 * 60 * 1000 + 30 * 1000); // 30 s left
    const body = (await (await call('GET', `/v1/files/${id}/url`)).json()) as any;
    expect(body.url).toContain('ttl=30');
    expect(body.expiresAt).toBe('2026-06-01T12:15:00.000Z');
  });

  it('honours an explicit attachment request', async () => {
    const id = await uploadFile();
    const body = (await (await call('GET', `/v1/files/${id}/url?disposition=attachment`)).json()) as any;
    expect(body.disposition).toBe('attachment');
  });

  it('refuses pending, expired, foreign and unknown files', async () => {
    const pending = ((await (await call('POST', '/v1/files', { body: upload })).json()) as any).file.id;
    expect(await errorCode(await call('GET', `/v1/files/${pending}/url`))).toBe('UPLOAD_INCOMPLETE');

    const id = await uploadFile();
    expect((await call('GET', `/v1/files/${id}/url`, { token: 'token-b' })).status).toBe(404);
    expect((await call('GET', `/v1/files/${id}/url?disposition=evil`)).status).toBe(400);

    f.clock.t = new Date(f.clock.t.getTime() + 2 * 60 * 60 * 1000);
    expect((await call('GET', `/v1/files/${id}/url`)).status).toBe(410);
  });
});

describe('DELETE /v1/files/:id', () => {
  it('right after upload: deletes the bytes but keeps a tombstone while the upload URL lives', async () => {
    const id = await uploadFile();
    const key = f.files.rows.get(id)!.r2_key;
    expect((await call('DELETE', `/v1/files/${id}`)).status).toBe(204);
    expect(f.store.objects.has(key)).toBe(false);
    expect(f.files.rows.get(id)?.status).toBe('deleted');

    // Hidden from the user everywhere...
    expect((await call('DELETE', `/v1/files/${id}`)).status).toBe(404);
    expect((await call('GET', `/v1/files/${id}/url`)).status).toBe(404);
    expect(((await (await call('GET', '/v1/files')).json()) as any).files).toHaveLength(0);

    // ...and a re-PUT through the old URL is still tracked, so cleanup removes it.
    f.store.objects.set(key, 100);
    f.clock.t = new Date(f.clock.t.getTime() + 31 * 60 * 1000);
    await runCleanup(f.svc);
    expect(f.store.objects.has(key)).toBe(false);
    expect(f.files.rows.has(id)).toBe(false);
  });

  it('after the upload URL is dead: deletes the bytes and the row', async () => {
    const id = await uploadFile({ expiry: '7d' });
    const key = f.files.rows.get(id)!.r2_key;
    f.clock.t = new Date(f.clock.t.getTime() + 17 * 60 * 1000);
    expect((await call('DELETE', `/v1/files/${id}`)).status).toBe(204);
    expect(f.store.objects.has(key)).toBe(false);
    expect(f.files.rows.has(id)).toBe(false);
  });

  it("can't delete another user's file", async () => {
    const id = await uploadFile();
    expect((await call('DELETE', `/v1/files/${id}`, { token: 'token-b' })).status).toBe(404);
    expect(f.files.rows.has(id)).toBe(true);
  });

  it('keeps the row if the R2 delete fails, so it can be retried', async () => {
    const id = await uploadFile();
    f.store.failDelete = true;
    expect((await call('DELETE', `/v1/files/${id}`)).status).toBe(500);
    expect(f.files.rows.has(id)).toBe(true);
  });
});

describe('POST /v1/devices', () => {
  const dev = { id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', name: 'Work Mac', platform: 'chrome' };

  it('registers and re-registers a device', async () => {
    expect((await call('POST', '/v1/devices', { body: dev })).status).toBe(200);
    const again = (await (await call('POST', '/v1/devices', { body: { ...dev, name: 'Home Mac' } })).json()) as any;
    expect(again.name).toBe('Home Mac');
  });

  it('caps devices per user', async () => {
    for (let i = 0; i < 10; i++) {
      const id = `cccccccc-cccc-4ccc-8ccc-${String(i).padStart(12, '0')}`;
      expect((await call('POST', '/v1/devices', { body: { ...dev, id } })).status).toBe(200);
    }
    expect((await call('POST', '/v1/devices', { body: dev })).status).toBe(400);
  });

  it("can't take over another user's device id", async () => {
    await call('POST', '/v1/devices', { body: dev });
    expect((await call('POST', '/v1/devices', { body: dev, token: 'token-b' })).status).toBe(400);
  });
});

describe('helpers', () => {
  it('cursor round-trips and keeps microsecond timestamps', () => {
    const c = { createdAt: '2026-06-01T12:00:00.123456+00:00', id: USER_A };
    expect(decodeCursor(encodeCursor(c))).toEqual(c);
  });

  it('content-disposition has an ASCII fallback and an exact UTF-8 name', () => {
    expect(contentDisposition('attachment', 'résumé "v2".pdf')).toBe(
      `attachment; filename="r_sum_ _v2_.pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%22v2%22.pdf`,
    );
  });
});
