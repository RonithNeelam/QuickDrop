import { ApiClientError } from '@quickdrop/api';
import { describe, expect, it, vi } from 'vitest';
import * as store from '../src/lib/jobStore';
import {
  CancelledError,
  PutError,
  precheckFile,
  runUpload,
  throttleProgress,
  uploadName,
  type UploadDeps,
  type UploadJob,
} from '../src/lib/uploads';

const job = (over: Partial<UploadJob> = {}): UploadJob => ({
  id: 'job-1',
  ownerId: 'user-a',
  name: 'photo.png',
  mimeType: 'image/png',
  sizeBytes: 3,
  expiry: '1h',
  status: 'uploading',
  progress: 0,
  runId: 1,
  fileId: null,
  createdAt: 1,
  updatedAt: 1,
  ...over,
});

const readyFile = { id: 'file-1', name: 'photo.png', status: 'ready' };

function deps(over: Partial<UploadDeps> = {}) {
  const updates: Array<Partial<UploadJob>> = [];
  const sleeps: number[] = [];
  const controller = new AbortController();
  const api = {
    createUpload: vi.fn(async () => ({
      file: { id: 'file-1' },
      uploadUrl: 'https://r2.test/put',
      uploadHeaders: { 'content-type': 'image/png' },
      uploadUrlExpiresAt: 'x',
    })),
    completeUpload: vi.fn(async () => ({ file: readyFile })),
    deleteFile: vi.fn(async () => undefined),
  };
  const d = {
    api,
    getBlob: vi.fn(async () => new Blob([new Uint8Array([1, 2, 3])])),
    deleteBlob: vi.fn(async () => undefined),
    put: vi.fn(async (_u: string, _h: Record<string, string>, _b: Blob, onProgress: (f: number) => void) => {
      onProgress(0.5);
      onProgress(1);
    }),
    update: async (p: Partial<UploadJob>) => {
      updates.push(p);
    },
    signal: controller.signal,
    sleep: async (ms: number) => {
      sleeps.push(ms);
    },
    ...over,
  } as unknown as UploadDeps & { api: typeof api; put: ReturnType<typeof vi.fn> };
  return { d, updates, api, sleeps, controller };
}

const statuses = (updates: Array<Partial<UploadJob>>) => updates.map((u) => u.status).filter(Boolean);

describe('runUpload', () => {
  it('creates, uploads, completes, reports the finished file, then removes the stored copy', async () => {
    const { d, updates, api } = deps();
    await runUpload(job(), d);
    expect(api.createUpload).toHaveBeenCalledWith({ name: 'photo.png', mimeType: 'image/png', sizeBytes: 3, expiry: '1h' });
    expect(d.put).toHaveBeenCalledWith('https://r2.test/put', { 'content-type': 'image/png' }, expect.any(Blob), expect.any(Function), d.signal);
    expect(api.completeUpload).toHaveBeenCalledWith('file-1');
    expect(api.deleteFile).not.toHaveBeenCalled();
    expect(d.deleteBlob).toHaveBeenCalledWith('job-1');
    expect(statuses(updates)).toEqual(['finishing', 'done']);
    expect(updates.at(-1)).toMatchObject({ status: 'done', file: readyFile });
    expect(updates).toContainEqual({ progress: 0.5 });
  });

  it('declares the stored blob size, not the size recorded at enqueue time', async () => {
    const { d, api } = deps();
    await runUpload(job({ sizeBytes: 999 }), d);
    expect(api.createUpload).toHaveBeenCalledWith(expect.objectContaining({ sizeBytes: 3 }));
  });

  it('fails cleanly when the stored file is gone, without calling the API', async () => {
    const { d, updates, api } = deps({ getBlob: vi.fn(async () => null) });
    await runUpload(job(), d);
    expect(api.createUpload).not.toHaveBeenCalled();
    expect(updates.at(-1)).toMatchObject({ status: 'error', error: expect.stringContaining('no longer available') });
  });

  it('waits and retries when rate limited, then succeeds', async () => {
    const { d, api, updates, sleeps } = deps();
    api.createUpload.mockRejectedValueOnce(new ApiClientError('RATE_LIMITED', 'slow down', 429));
    api.createUpload.mockRejectedValueOnce(new ApiClientError('RATE_LIMITED', 'slow down', 429));
    await runUpload(job(), d);
    expect(api.createUpload).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([3_000, 10_000]);
    expect(updates.at(-1)).toMatchObject({ status: 'done' });
  });

  it('gives up on rate limits after the last retry', async () => {
    const { d, api, updates } = deps();
    api.createUpload.mockRejectedValue(new ApiClientError('RATE_LIMITED', 'slow down', 429));
    await runUpload(job(), d);
    expect(api.createUpload).toHaveBeenCalledTimes(4);
    expect(updates.at(-1)).toMatchObject({ status: 'error', error: expect.stringContaining('Too many requests') });
  });

  it('does not retry quota errors, and has nothing to roll back', async () => {
    const { d, api, updates } = deps();
    api.createUpload.mockRejectedValue(new ApiClientError('QUOTA_BYTES_EXCEEDED', 'full', 409));
    await runUpload(job(), d);
    expect(api.createUpload).toHaveBeenCalledTimes(1);
    expect(api.deleteFile).not.toHaveBeenCalled();
    expect(updates.at(-1)).toMatchObject({ status: 'error', error: expect.stringContaining('storage is full') });
  });

  it('retries a PUT that hit a network problem, with the same signed URL', async () => {
    const { d, api, updates } = deps();
    d.put.mockRejectedValueOnce(new PutError('interrupted', true));
    await runUpload(job(), d);
    expect(d.put).toHaveBeenCalledTimes(2);
    expect(api.createUpload).toHaveBeenCalledTimes(1);
    expect(updates.at(-1)).toMatchObject({ status: 'done' });
  });

  it('does not retry a PUT that storage rejected, and deletes the file record', async () => {
    const { d, api, updates } = deps();
    d.put.mockRejectedValue(new PutError('Storage rejected the upload (HTTP 403).', false));
    await runUpload(job(), d);
    expect(d.put).toHaveBeenCalledTimes(1);
    expect(api.deleteFile).toHaveBeenCalledWith('file-1');
    expect(api.completeUpload).not.toHaveBeenCalled();
    expect(d.deleteBlob).not.toHaveBeenCalled(); // kept for Retry
    expect(updates.at(-1)).toMatchObject({ status: 'error', error: 'Storage rejected the upload (HTTP 403).', fileId: null });
  });

  it('retries completing after a lost response instead of deleting a finished file', async () => {
    const { d, api, updates } = deps();
    api.completeUpload.mockRejectedValueOnce(new ApiClientError('NETWORK', 'Failed to fetch', 0));
    await runUpload(job(), d);
    expect(api.completeUpload).toHaveBeenCalledTimes(2);
    expect(api.deleteFile).not.toHaveBeenCalled();
    expect(updates.at(-1)).toMatchObject({ status: 'done' });
  });

  it('deletes the file record when completing fails for good', async () => {
    const { d, api, updates } = deps();
    api.completeUpload.mockRejectedValue(new ApiClientError('SIZE_MISMATCH', 'size', 409));
    await runUpload(job(), d);
    expect(api.completeUpload).toHaveBeenCalledTimes(1);
    expect(api.deleteFile).toHaveBeenCalledWith('file-1');
    expect(updates.at(-1)).toMatchObject({ status: 'error', error: 'The upload did not finish. Please try again.' });
  });

  it('stops when cancelled and rolls back the file record', async () => {
    const { d, api, updates, controller } = deps();
    d.put.mockImplementation(async () => {
      controller.abort();
      throw new CancelledError();
    });
    await runUpload(job(), d);
    expect(api.deleteFile).toHaveBeenCalledWith('file-1');
    expect(api.completeUpload).not.toHaveBeenCalled();
    expect(updates.at(-1)).toMatchObject({ status: 'error', error: 'Cancelled.' });
  });

  it('does not start when already cancelled', async () => {
    const { d, api, updates, controller } = deps();
    controller.abort();
    await runUpload(job(), d);
    expect(api.createUpload).not.toHaveBeenCalled();
    expect(updates.at(-1)).toMatchObject({ status: 'error', error: 'Cancelled.' });
  });

  it('still reports failure if the rollback delete also fails', async () => {
    const { d, api, updates } = deps();
    d.put.mockRejectedValue(new PutError('net', false));
    api.deleteFile.mockRejectedValueOnce(new Error('offline'));
    await runUpload(job(), d);
    expect(updates.at(-1)).toMatchObject({ status: 'error', error: 'net' });
  });
});

describe('precheckFile / uploadName', () => {
  it('accepts a normal file', () => {
    expect(precheckFile({ name: 'a.pdf', type: 'application/pdf', size: 10 }, '24h')).toBeNull();
  });
  it('rejects empty and oversized files', () => {
    expect(precheckFile({ name: 'a.txt', type: 'text/plain', size: 0 }, '24h')).toMatch(/empty/);
    expect(precheckFile({ name: 'big.mov', type: 'video/quicktime', size: 100 * 1024 * 1024 + 1 }, '24h')).toMatch(/too large/);
  });
  it('accepts exactly the size limit', () => {
    expect(precheckFile({ name: 'max.bin', type: '', size: 100 * 1024 * 1024 }, '24h')).toBeNull();
  });
  it('gives nameless pasted files a name instead of rejecting them', () => {
    expect(uploadName({ name: '' })).toBe('pasted-file');
    expect(uploadName({ name: 'x.png' })).toBe('x.png');
    expect(precheckFile({ name: '', type: 'image/png', size: 5 }, '24h')).toBeNull();
  });
});

describe('throttleProgress', () => {
  it('passes the first and final update and drops ones inside the interval', () => {
    let t = 0;
    const seen: number[] = [];
    const fn = throttleProgress((f) => seen.push(f), 250, () => t);
    fn(0.1);
    t = 100;
    fn(0.2);
    t = 300;
    fn(0.3);
    t = 310;
    fn(1);
    expect(seen).toEqual([0.1, 0.3, 1]);
  });
});

describe('job store', () => {
  const NOW = 1000;
  const base = store.enqueue(
    {},
    [
      { id: 'b', ownerId: 'u', name: 'b', mimeType: 'x/y', sizeBytes: 1, expiry: '1h' },
      { id: 'a', ownerId: 'u', name: 'a', mimeType: 'x/y', sizeBytes: 1, expiry: '1h' },
    ],
    100,
  );

  it('enqueues as queued, never resets an existing job, and hands out the oldest first', () => {
    expect(base.a).toMatchObject({ status: 'queued', runId: 0, fileId: null });
    const claimed = store.claim(base, 'a', NOW);
    expect(store.enqueue(claimed, [{ id: 'a', ownerId: 'u', name: 'a', mimeType: 'x/y', sizeBytes: 1, expiry: '1h' }], NOW).a!.status).toBe('uploading');
    const jobs = { ...base, c: { ...base.a!, id: 'c', createdAt: 50 } };
    expect(store.nextQueued(jobs)?.id).toBe('c');
    expect(store.activeCount(base)).toBe(2);
  });

  it('claim starts a new run; only queued jobs can be claimed', () => {
    const jobs = store.claim(base, 'a', NOW);
    expect(jobs.a).toMatchObject({ status: 'uploading', runId: 1, updatedAt: NOW });
    expect(store.claim(jobs, 'a', NOW)).toBe(jobs);
  });

  it('ignores updates from an older run, for finished jobs, and for unknown jobs', () => {
    let jobs = store.claim(base, 'a', NOW);
    expect(store.applyUpdate(jobs, 'a', 0, { progress: 0.5 }, NOW)).toBe(jobs);
    jobs = store.applyUpdate(jobs, 'a', 1, { progress: 0.5 }, NOW);
    expect(jobs.a!.progress).toBe(0.5);
    jobs = store.applyUpdate(jobs, 'a', 1, { status: 'done' }, NOW);
    // A late progress event or even a status from the uploader can't revive a finished job.
    expect(store.applyUpdate(jobs, 'a', 1, { status: 'uploading', progress: 0.4 }, NOW)).toBe(jobs);
    expect(store.applyUpdate(jobs, 'missing', 1, { progress: 1 }, NOW)).toBe(jobs);
  });

  it('updates cannot change identity fields', () => {
    const jobs = store.claim(base, 'a', NOW);
    const after = store.applyUpdate(jobs, 'a', 1, { ownerId: 'evil', runId: 9, progress: 0.1 } as Partial<UploadJob>, NOW);
    expect(after.a).toMatchObject({ ownerId: 'u', runId: 1, progress: 0.1 });
  });

  it('a cancelled running job ignores the rest of its run', () => {
    let jobs = store.claim(base, 'a', NOW);
    jobs = store.fail(jobs, 'a', 'Cancelled.', NOW);
    expect(jobs.a).toMatchObject({ status: 'error', error: 'Cancelled.' });
    expect(store.applyUpdate(jobs, 'a', 1, { status: 'done' }, NOW)).toBe(jobs);
  });

  it('retries only failed jobs, clearing the error; the next claim is a new run', () => {
    let jobs = store.claim(base, 'a', NOW);
    jobs = store.applyUpdate(jobs, 'a', 1, { status: 'error', error: 'boom', fileId: 'f' }, NOW);
    jobs = store.retry(jobs, 'a', NOW);
    expect(jobs.a).toMatchObject({ status: 'queued', progress: 0, error: undefined, fileId: null });
    expect(store.claim(jobs, 'a', NOW).a!.runId).toBe(2);
    expect(store.retry(base, 'b', NOW)).toBe(base); // queued, not failed
  });

  it('dismisses only finished jobs', () => {
    const jobs = store.fail(base, 'a', 'x', NOW);
    const { jobs: after, removed } = store.dismiss(jobs, ['a', 'b', 'nope']);
    expect(removed).toEqual(['a']);
    expect(Object.keys(after)).toEqual(['b']);
  });

  it('fails running jobs nobody is running, leaving queued ones queued', () => {
    const jobs = store.claim(base, 'a', NOW);
    const after = store.failOrphans(jobs, NOW);
    expect(after.a).toMatchObject({ status: 'error' });
    expect(after.b!.status).toBe('queued');
    expect(store.hasQueued(after)).toBe(true);
    expect(store.failOrphans(base, NOW)).toBe(base); // nothing running: unchanged
  });
});
