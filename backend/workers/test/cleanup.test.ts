import { describe, expect, it } from 'vitest';
import { runCleanup } from '../src/cleanup.ts';
import { makeFakeServices, USER_A } from './fakes.ts';

const HOUR = 60 * 60 * 1000;

async function seed(f: ReturnType<typeof makeFakeServices>, expiresInMs: number | null, ready = true) {
  const row = await f.files.createPending({
    ownerId: USER_A,
    name: 'x',
    mimeType: 'text/plain',
    sizeBytes: 1,
    expiresAt: expiresInMs === null ? null : new Date(f.clock.t.getTime() + expiresInMs),
    maxTotalBytes: 1e9,
    maxActiveFiles: 1e6,
  });
  if (ready) await f.files.markReady(USER_A, row.id);
  f.store.objects.set(row.r2_key, 1);
  return row;
}

describe('runCleanup', () => {
  it('deletes expired files and stale pending uploads, keeps the rest', async () => {
    const f = makeFakeServices();
    const expiring = await seed(f, HOUR);
    const keeper = await seed(f, 24 * HOUR);
    const forever = await seed(f, null);
    const abandoned = await seed(f, 24 * HOUR, false);

    f.clock.t = new Date(f.clock.t.getTime() + 2 * HOUR);
    const r = await runCleanup(f.svc);

    expect(r).toEqual({ deleted: 2, failed: false });
    expect([...f.files.rows.keys()].sort()).toEqual([keeper.id, forever.id].sort());
    expect(f.store.objects.has(expiring.r2_key)).toBe(false);
    expect(f.store.objects.has(abandoned.r2_key)).toBe(false);
  });

  it('works through multiple batches', async () => {
    const f = makeFakeServices();
    for (let i = 0; i < 7; i++) await seed(f, HOUR);
    f.clock.t = new Date(f.clock.t.getTime() + 2 * HOUR);
    const r = await runCleanup(f.svc, { batchSize: 3, maxBatches: 10, pendingGraceSeconds: 3600 });
    expect(r.deleted).toBe(7);
    expect(f.store.deleted.map((b) => b.length)).toEqual([3, 3, 1]);
    expect(f.files.rows.size).toBe(0);
  });

  it('stops after maxBatches so one run is bounded', async () => {
    const f = makeFakeServices();
    for (let i = 0; i < 10; i++) await seed(f, HOUR);
    f.clock.t = new Date(f.clock.t.getTime() + 2 * HOUR);
    const r = await runCleanup(f.svc, { batchSize: 2, maxBatches: 2, pendingGraceSeconds: 3600 });
    expect(r.deleted).toBe(4);
    expect(f.files.rows.size).toBe(6);
  });

  it('keeps rows when R2 delete fails, so the next run retries', async () => {
    const f = makeFakeServices();
    await seed(f, HOUR);
    f.clock.t = new Date(f.clock.t.getTime() + 2 * HOUR);
    f.store.failDelete = true;
    expect(await runCleanup(f.svc)).toEqual({ deleted: 0, failed: true });
    expect(f.files.rows.size).toBe(1);

    f.store.failDelete = false;
    expect(await runCleanup(f.svc)).toEqual({ deleted: 1, failed: false });
  });

  it('retries cleanly when the row delete fails after R2 succeeded', async () => {
    const f = makeFakeServices();
    await seed(f, HOUR);
    f.clock.t = new Date(f.clock.t.getTime() + 2 * HOUR);
    f.files.failDeleteByIds = true;
    expect((await runCleanup(f.svc)).failed).toBe(true);
    f.files.failDeleteByIds = false;
    // Object is already gone; deleting a missing key again must still succeed.
    expect(await runCleanup(f.svc)).toEqual({ deleted: 1, failed: false });
  });
});
