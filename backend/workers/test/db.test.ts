// Checks the HTTP requests supabase-js actually sends for our repo methods, and
// how PostgREST errors are mapped, using a stubbed fetch (no network).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { supabaseFileRepo } from '../src/db.ts';

const URL_BASE = 'https://proj.supabase.co';
const OWNER = '11111111-1111-4111-8111-111111111111';

interface Captured { method: string; url: string; body: unknown }
let calls: Captured[];
let reply: { status: number; body: unknown };

beforeEach(() => {
  calls = [];
  reply = { status: 200, body: null };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const text = await req.text();
    calls.push({ method: req.method, url: req.url, body: text ? JSON.parse(text) : undefined });
    return new Response(reply.body === null ? null : JSON.stringify(reply.body), {
      status: reply.status,
      headers: { 'content-type': 'application/json' },
    });
  });
});
afterEach(() => vi.unstubAllGlobals());

// A distinct key per test avoids the module-level client cache hiding the stub.
let n = 0;
const repo = () => supabaseFileRepo(URL_BASE, `sb_secret_test_${++n}`);

describe('supabaseFileRepo', () => {
  it('deleteByIds sends ids in a POST body, keeping the URL short', async () => {
    const ids = Array.from({ length: 500 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    reply = { status: 204, body: null };
    await repo().deleteByIds(ids);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.url).toBe(`${URL_BASE}/rest/v1/rpc/delete_files`);
    expect(calls[0]!.body).toEqual({ p_ids: ids });
  });

  it('maps quota errors raised by create_pending_file', async () => {
    reply = { status: 400, body: { code: 'P0001', message: 'QUOTA_BYTES_EXCEEDED', details: null, hint: null } };
    await expect(
      repo().createPending({
        ownerId: OWNER, name: 'a', mimeType: 'a/b', sizeBytes: 1, expiresAt: null, maxTotalBytes: 1, maxActiveFiles: 1,
      }),
    ).rejects.toMatchObject({ code: 'QUOTA_BYTES_EXCEEDED' });
    expect(calls[0]!.url).toBe(`${URL_BASE}/rest/v1/rpc/create_pending_file`);
    expect(calls[0]!.body).toMatchObject({ p_owner: OWNER, p_expires_at: null });
  });

  it('maps the device limit error', async () => {
    reply = { status: 400, body: { code: 'P0001', message: 'DEVICE_LIMIT_EXCEEDED', details: null, hint: null } };
    await expect(
      repo().registerDevice(OWNER, { id: OWNER, name: 'Mac', platform: 'chrome' }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(calls[0]!.body).toMatchObject({ p_max_devices: 10 });
  });

  it('turns unexpected database errors into plain (500) errors', async () => {
    reply = { status: 500, body: { code: 'XX000', message: 'boom', details: null, hint: null } };
    const err = await repo().getOwned(OWNER, OWNER).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as { code?: string }).code).toBeUndefined();
  });

  it('getOwned filters by both id and owner', async () => {
    reply = { status: 200, body: [] };
    expect(await repo().getOwned(OWNER, 'f-id')).toBeNull();
    const u = new URL(calls[0]!.url);
    expect(u.pathname).toBe('/rest/v1/files');
    expect(u.searchParams.get('id')).toBe('eq.f-id');
    expect(u.searchParams.get('owner_id')).toBe(`eq.${OWNER}`);
  });

  it('cleanup passes the grace period as an interval string', async () => {
    reply = { status: 200, body: [] };
    await repo().dueForCleanup(500, 1800);
    expect(calls[0]!.body).toEqual({ p_limit: 500, p_pending_grace: '1800 seconds' });
  });
});
