import { ApiClientError } from '@quickdrop/api';
import { describe, expect, it, vi } from 'vitest';
import * as store from '../src/lib/jobStore';
import { precheckFile, runUpload, throttleProgress, type UploadDeps, type UploadJob } from '../src/lib/uploads';

const job = (over: Partial<UploadJob> = {}): UploadJob => ({
  id: 'job-1',
  name: 'photo.png',
  mimeType: 'image/png',
  sizeBytes: 3,
  expiry: '1h',
  status: 'uploading',
  progress: 0,
  createdAt: 1,
  ...over,
});

function deps(over: Partial<UploadDeps> = {}) {
  const updates: Array<Partial<UploadJob>> = [];
  const api = {
    createUpload: vi.fn(async () => ({
      file: { id: 'file-1' },
      uploadUrl: 'https://r2.test/put',
      uploadHeaders: { 'content-type': 'image/png' },
      uploadUrlExpiresAt: 'x',
    })),
    completeUpload: vi.fn(async () => ({ file: { id: 'file-1' } })),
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
    update: (p: Partial<UploadJob>) => updates.push(p),
    ...over,
  } as unknown as UploadDeps & { api: typeof api };
  return { d, updates, api };
}

describe('runUpload', () => {
  it('creates, uploads, completes, then removes the stored file', async () => {
    const { d, updates, api } = deps();
    await runUpload(job(), d);
    expect(api.createUpload).toHaveBeenCalledWith({ name: 'photo.png', mimeType: 'image/png', sizeBytes: 3, expiry: '1h' });
    expect(d.put).toHaveBeenCalledWith('https://r2.test/put', { 'content-type': 'image/png' }, expect.any(Blob), expect.any(Function));
    expect(api.completeUpload).toHaveBeenCalledWith('file-1');
    expect(api.deleteFile).not.toHaveBeenCalled();
    expect(d.deleteBlob).toHaveBeenCalledWith('job-1');
    expect(updates.map((u) => u.status).filter(Boolean)).toEqual(['uploading', 'finishing', 'done']);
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

  it('deletes the file record when the upload to storage fails, and keeps the blob for retry', async () => {
    const { d, updates, api } = deps({ put: vi.fn(async () => Promise.reject(new Error('Storage rejected the upload (HTTP 403).'))) });
    await runUpload(job(), d);
    expect(api.deleteFile).toHaveBeenCalledWith('file-1');
    expect(api.completeUpload).not.toHaveBeenCalled();
    expect(d.deleteBlob).not.toHaveBeenCalled();
    expect(updates.at(-1)).toMatchObject({ status: 'error', error: 'Storage rejected the upload (HTTP 403).', fileId: undefined });
  });

  it('deletes the file record when completing fails', async () => {
    const { d, api, updates } = deps();
    api.completeUpload.mockRejectedValueOnce(new ApiClientError('SIZE_MISMATCH', 'size', 409));
    await runUpload(job(), d);
    expect(api.deleteFile).toHaveBeenCalledWith('file-1');
    expect(updates.at(-1)).toMatchObject({ status: 'error', error: 'The upload did not finish. Please try again.' });
  });

  it('reports API errors (quota) with a readable message and nothing to roll back', async () => {
    const { d, api, updates } = deps();
    api.createUpload.mockRejectedValueOnce(new ApiClientError('QUOTA_BYTES_EXCEEDED', 'full', 409));
    await runUpload(job(), d);
    expect(api.deleteFile).not.toHaveBeenCalled();
    expect(updates.at(-1)).toMatchObject({ status: 'error', error: expect.stringContaining('storage is full') });
  });

  it('still reports failure if the rollback delete also fails', async () => {
    const { d, api, updates } = deps({ put: vi.fn(async () => Promise.reject(new Error('net'))) });
    api.deleteFile.mockRejectedValueOnce(new Error('offline'));
    await runUpload(job(), d);
    expect(updates.at(-1)).toMatchObject({ status: 'error', error: 'net' });
  });
});

describe('precheckFile', () => {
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
  const base = store.enqueue(
    {},
    [
      { id: 'b', name: 'b', mimeType: 'x/y', sizeBytes: 1, expiry: '1h' },
      { id: 'a', name: 'a', mimeType: 'x/y', sizeBytes: 1, expiry: '1h' },
    ],
    100,
  );

  it('enqueues as queued and hands out the oldest first', () => {
    const jobs = { ...base, c: { ...base.a!, id: 'c', createdAt: 50 } };
    expect(store.nextQueued(jobs)?.id).toBe('c');
    expect(store.activeCount(base)).toBe(2);
  });

  it('ignores late progress for finished jobs but allows explicit status changes', () => {
    let jobs = store.applyUpdate(base, 'a', { status: 'done', progress: 1 });
    expect(store.applyUpdate(jobs, 'a', { progress: 0.4 })).toBe(jobs);
    jobs = store.applyUpdate(jobs, 'a', { status: 'error', error: 'x' });
    expect(jobs.a!.status).toBe('error');
    expect(store.applyUpdate(jobs, 'missing', { progress: 1 })).toBe(jobs);
  });

  it('retries only failed jobs and clears their error', () => {
    const failed = store.applyUpdate(base, 'a', { status: 'error', error: 'boom', fileId: 'f' });
    const retried = store.retry(failed, 'a');
    expect(retried.a).toMatchObject({ status: 'queued', progress: 0, error: undefined, fileId: undefined });
    expect(store.retry(base, 'b')).toBe(base); // queued, not failed
  });

  it('dismisses only finished jobs', () => {
    const jobs = store.applyUpdate(base, 'a', { status: 'done' });
    const { jobs: after, removed } = store.dismiss(jobs, ['a', 'b', 'nope']);
    expect(removed).toEqual(['a']);
    expect(Object.keys(after)).toEqual(['b']);
  });

  it('marks running jobs as interrupted after the uploader disappears', () => {
    const jobs = store.applyUpdate(base, 'a', { status: 'uploading' });
    const after = store.failInterrupted(jobs);
    expect(after.a).toMatchObject({ status: 'error' });
    expect(after.b!.status).toBe('queued');
  });
});
