// In-memory stand-ins for Supabase, R2 and JWT verification, used by route tests.
import type { DeviceRecord } from '@quickdrop/shared';
import { LIMITS } from '@quickdrop/validation';
import type { Env } from '../src/env.ts';
import { ApiError } from '../src/errors.ts';
import type { FileRepo, FileRow, ObjectStore, Services } from '../src/ports.ts';

export const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const USER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export const TOKENS: Record<string, string> = { 'token-a': USER_A, 'token-b': USER_B };

export const TEST_ENV = {
  ALLOWED_ORIGINS: 'chrome-extension://abc',
  RATE_LIMITER: { limit: async () => ({ success: true }) },
} as unknown as Env;

export class FakeRepo implements FileRepo {
  rows = new Map<string, FileRow>();
  devices = new Map<string, DeviceRecord & { owner: string }>();
  private seq = 0;
  failDeleteByIds = false;

  constructor(private now: () => Date) {}

  async createPending(i: Parameters<FileRepo['createPending']>[0]) {
    const live = [...this.rows.values()].filter(
      (r) => r.owner_id === i.ownerId && (r.expires_at === null || new Date(r.expires_at) > this.now()),
    );
    if (live.length >= i.maxActiveFiles) throw new ApiError('QUOTA_FILES_EXCEEDED', 'files');
    if (live.reduce((s, r) => s + r.size_bytes, 0) + i.sizeBytes > i.maxTotalBytes) {
      throw new ApiError('QUOTA_BYTES_EXCEEDED', 'bytes');
    }
    const n = ++this.seq;
    const id = `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    const row: FileRow = {
      id,
      owner_id: i.ownerId,
      r2_key: `${i.ownerId}/${id}`,
      name: i.name,
      mime_type: i.mimeType,
      size_bytes: i.sizeBytes,
      status: 'pending',
      // distinct, increasing µs timestamps like Postgres would return
      created_at: new Date(this.now().getTime() + n).toISOString().replace('Z', `${String(n).padStart(3, '0')}+00:00`),
      expires_at: i.expiresAt?.toISOString() ?? null,
      uploaded_at: null,
    };
    this.rows.set(id, row);
    return { ...row };
  }

  async getOwned(ownerId: string, id: string) {
    const r = this.rows.get(id);
    return r && r.owner_id === ownerId ? { ...r } : null;
  }

  async markReady(ownerId: string, id: string) {
    const r = this.rows.get(id);
    if (!r || r.owner_id !== ownerId || r.status !== 'pending') return null;
    r.status = 'ready';
    r.uploaded_at = this.now().toISOString();
    return { ...r };
  }

  async listReady(ownerId: string, limit: number, before: { createdAt: string; id: string } | null) {
    // Same ordering and keyset predicate as list_files: (created_at, id) descending.
    const key = (r: { created_at: string; id: string }) => `${r.created_at}|${r.id}`;
    return [...this.rows.values()]
      .filter((r) => r.owner_id === ownerId && r.status === 'ready')
      .filter((r) => r.expires_at === null || new Date(r.expires_at) > this.now())
      .sort((a, b) => (key(a) < key(b) ? 1 : -1))
      .filter((r) => !before || key(r) < key({ created_at: before.createdAt, id: before.id }))
      .slice(0, limit);
  }

  async deleteOwned(ownerId: string, id: string) {
    if (this.rows.get(id)?.owner_id === ownerId) this.rows.delete(id);
  }

  async tombstone(ownerId: string, id: string) {
    const r = this.rows.get(id);
    if (r && r.owner_id === ownerId) r.status = 'deleted';
  }

  async dueForCleanup(limit: number, graceSeconds: number) {
    const now = this.now().getTime();
    return [...this.rows.values()]
      .filter(
        (r) =>
          (r.expires_at !== null && new Date(r.expires_at).getTime() <= now) ||
          ((r.status === 'pending' || r.status === 'deleted') && new Date(r.created_at.slice(0, 23) + 'Z').getTime() < now - graceSeconds * 1000),
      )
      .slice(0, limit)
      .map((r) => ({ id: r.id, r2_key: r.r2_key }));
  }

  async deleteByIds(ids: string[]) {
    if (this.failDeleteByIds) throw new Error('db down');
    for (const id of ids) this.rows.delete(id);
  }

  async registerDevice(ownerId: string, d: { id: string; name: string; platform: DeviceRecord['platform'] }) {
    const existing = this.devices.get(d.id);
    if (existing && existing.owner !== ownerId) return null;
    if (!existing && [...this.devices.values()].filter((x) => x.owner === ownerId).length >= LIMITS.maxDevicesPerUser) {
      throw new ApiError('INVALID_REQUEST', 'device limit');
    }
    const now = this.now().toISOString();
    const rec = { id: d.id, name: d.name, platform: d.platform, createdAt: existing?.createdAt ?? now, lastSeenAt: now, owner: ownerId };
    this.devices.set(d.id, rec);
    const { owner: _owner, ...out } = rec;
    return out;
  }
}

export class FakeStore implements ObjectStore {
  objects = new Map<string, number>();
  deleted: string[][] = [];
  failDelete = false;

  async presignPut(key: string, contentType: string, size: number, ttl: number) {
    return { url: `https://r2.test/${key}?put&size=${size}&ttl=${ttl}`, headers: { 'content-type': contentType } };
  }
  async presignGet(key: string, o: { contentType: string; contentDisposition: string; ttlSeconds: number }) {
    return `https://r2.test/${key}?get&ttl=${o.ttlSeconds}&ct=${encodeURIComponent(o.contentType)}&cd=${encodeURIComponent(o.contentDisposition)}`;
  }
  async head(key: string) {
    const size = this.objects.get(key);
    return size === undefined ? null : { size };
  }
  async delete(keys: string[]) {
    if (this.failDelete) throw new Error('r2 down');
    this.deleted.push(keys);
    for (const k of keys) this.objects.delete(k);
  }
}

export function makeFakeServices(start = new Date('2026-06-01T12:00:00Z')) {
  const clock = { t: start };
  const now = () => clock.t;
  const files = new FakeRepo(now);
  const store = new FakeStore();
  const svc: Services = {
    auth: {
      async verify(token) {
        const id = TOKENS[token];
        if (!id) throw new ApiError('UNAUTHORIZED', 'bad token');
        return { id };
      },
    },
    files,
    store,
    now,
  };
  return { svc, files, store, clock };
}
