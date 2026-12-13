// Background uploads: job model, messages between extension contexts, and the upload steps.
//
// Who does what:
// - popup / inbox page: saves each file in IndexedDB, then sends `uploads/enqueue`.
// - background service worker: owns the job list (chrome.storage.session), hands jobs to
//   the uploader one at a time, gives it a fresh access token for every API call, sets the
//   badge, and closes the uploader when idle.
// - offscreen document: the uploader. It survives the popup closing and can use
//   XMLHttpRequest, which (unlike fetch) reports upload progress.
// Pages watch the job list through storage change events.

import { ApiClientError, type ApiClient, type ClientErrorCode } from '@quickdrop/api';
import type { ExpiryOption, FileRecord } from '@quickdrop/shared';
import { validateCreateUpload } from '@quickdrop/validation';
import { userMessage } from './errors';

export type UploadStatus = 'queued' | 'uploading' | 'finishing' | 'done' | 'error';

export interface UploadJob {
  id: string;
  /** Supabase user id of the account that queued the file. Only that account may upload it. */
  ownerId: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  expiry: ExpiryOption;
  status: UploadStatus;
  /** 0..1, bytes sent to storage. */
  progress: number;
  /** Increments every time the job is handed to the uploader; stale updates are ignored. */
  runId: number;
  /** Set once the API created the file record (`null` otherwise). */
  fileId: string | null;
  /** The finished file, so open pages can show it without re-listing the inbox. */
  file?: FileRecord;
  error?: string;
  createdAt: number;
  updatedAt: number;
}

export type NewUploadJob = Pick<UploadJob, 'id' | 'ownerId' | 'name' | 'mimeType' | 'sizeBytes' | 'expiry'>;

/** chrome.storage.session key (in memory, cleared when the browser closes). */
export const JOBS_KEY = 'uploads';

export type UploadMessage =
  // pages → background
  | { type: 'uploads/enqueue'; jobs: NewUploadJob[] }
  | { type: 'uploads/retry'; id: string }
  | { type: 'uploads/cancel'; id: string }
  | { type: 'uploads/dismiss'; ids: string[] }
  | { type: 'uploads/reset' }
  /** Restart the uploader if jobs are waiting (e.g. it stopped while offline). */
  | { type: 'uploads/resume' }
  // uploader → background
  | { type: 'uploads/next' }
  | { type: 'uploads/token' }
  | { type: 'uploads/update'; id: string; runId: number; patch: Partial<UploadJob> }
  | { type: 'uploads/idle' }
  // background → uploader
  | { type: 'uploads/wake' }
  | { type: 'uploads/abort'; id: string };

export function isUploadMessage(value: unknown): value is UploadMessage {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { type?: unknown }).type === 'string' &&
    (value as { type: string }).type.startsWith('uploads/')
  );
}

export function isFinished(job: UploadJob): boolean {
  return job.status === 'done' || job.status === 'error';
}

/** Name used when a pasted file has none. */
export function uploadName(file: { name: string }): string {
  return file.name.trim() === '' ? 'pasted-file' : file.name;
}

/**
 * Checks a file before it is queued, with the same rules the API uses, so obvious
 * problems (too big, empty) show up instantly instead of after a round trip.
 * Returns an error message, or `null` if the file can be queued.
 */
export function precheckFile(file: { name: string; type: string; size: number }, expiry: ExpiryOption): string | null {
  const name = uploadName(file);
  if (file.size === 0) return `"${name}" is empty.`;
  const result = validateCreateUpload({ name, mimeType: file.type, sizeBytes: file.size, expiry });
  if (result.ok) return null;
  if (result.code === 'FILE_TOO_LARGE') return `"${name}" is too large (limit 100 MB per file).`;
  return `"${name}": ${result.message}`;
}

/** A failed PUT. `retryable`: a network problem or server error, worth trying again. */
export class PutError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = 'PutError';
    this.retryable = retryable;
  }
}

export class CancelledError extends Error {
  constructor() {
    super('Cancelled.');
    this.name = 'CancelledError';
  }
}

export interface UploadDeps {
  api: Pick<ApiClient, 'createUpload' | 'completeUpload' | 'deleteFile'>;
  getBlob(id: string): Promise<Blob | null>;
  deleteBlob(id: string): Promise<unknown>;
  /** PUT the bytes to the presigned URL. Must reject with `PutError` (or `CancelledError`). */
  put(url: string, headers: Record<string, string>, blob: Blob, onProgress: (fraction: number) => void, signal: AbortSignal): Promise<void>;
  /** Final updates (done/error) are awaited so they aren't lost. */
  update(patch: Partial<UploadJob>): Promise<void>;
  signal: AbortSignal;
  /** Injected for tests. */
  sleep?: (ms: number) => Promise<void>;
}

/** Delays between attempts; the number of retries is the array length. */
const CREATE_RETRY_DELAYS = [3_000, 10_000, 30_000];
const PUT_RETRY_DELAYS = [2_000, 5_000];
const COMPLETE_RETRY_DELAYS = [2_000, 5_000, 15_000];

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function retryableApiError(err: unknown, codes: ClientErrorCode[]): boolean {
  return err instanceof ApiClientError && codes.includes(err.code);
}

/**
 * Runs one upload: create the file record (reserves quota) → PUT bytes to R2 → complete.
 * Never throws; the outcome is reported through `update`.
 *
 * Retries: creating retries when rate limited or offline; the PUT retries network
 * failures with the same signed URL (so the same quota reservation is reused);
 * completing retries transient errors, and is safe to repeat (the API returns the
 * file if it's already complete), so a lost response doesn't turn a finished upload
 * into a failure.
 *
 * On failure after the record exists, the record is deleted. Note the server keeps a
 * short-lived "tombstone" that still counts toward quota until cleanup (up to ~30 min),
 * because the signed upload URL could still be used. The stored blob is kept on failure
 * (for retry) and removed on success.
 */
export async function runUpload(job: UploadJob, deps: UploadDeps): Promise<void> {
  const sleep = deps.sleep ?? realSleep;
  const checkCancelled = () => {
    if (deps.signal.aborted) throw new CancelledError();
  };
  async function attempt<T>(fn: () => Promise<T>, delays: number[], shouldRetry: (err: unknown) => boolean): Promise<T> {
    for (let i = 0; ; i++) {
      checkCancelled();
      try {
        return await fn();
      } catch (err) {
        if (i >= delays.length || !shouldRetry(err) || deps.signal.aborted) throw err;
        await sleep(delays[i]!);
      }
    }
  }

  let fileId: string | null = null;
  try {
    const blob = await deps.getBlob(job.id);
    if (!blob) throw new Error('This file is no longer available. Add it again.');

    const created = await attempt(
      () => deps.api.createUpload({ name: job.name, mimeType: job.mimeType, sizeBytes: blob.size, expiry: job.expiry }),
      CREATE_RETRY_DELAYS,
      (err) => retryableApiError(err, ['RATE_LIMITED', 'NETWORK']),
    );
    fileId = created.file.id;
    void deps.update({ fileId });

    await attempt(
      () => deps.put(created.uploadUrl, created.uploadHeaders, blob, (fraction) => void deps.update({ progress: fraction }), deps.signal),
      PUT_RETRY_DELAYS,
      (err) => err instanceof PutError && err.retryable,
    );

    void deps.update({ status: 'finishing', progress: 1 });
    const done = await attempt(
      () => deps.api.completeUpload(fileId!),
      COMPLETE_RETRY_DELAYS,
      (err) => retryableApiError(err, ['NETWORK', 'RATE_LIMITED', 'INTERNAL']),
    );
    fileId = null; // the file is ready; nothing to roll back any more

    await deps.update({ status: 'done', progress: 1, file: done.file });
    await deps.deleteBlob(job.id).catch(() => undefined);
  } catch (err) {
    if (fileId) await deps.api.deleteFile(fileId).catch(() => undefined);
    await deps.update({ status: 'error', error: err instanceof CancelledError ? 'Cancelled.' : userMessage(err), fileId: null });
  }
}

/** Headers the browser sets itself; XMLHttpRequest refuses to set them. */
const FORBIDDEN_HEADERS = new Set(['content-length', 'host', 'connection']);
/** Abort a PUT that has sent nothing for this long (a hung connection). */
const STALL_MS = 60_000;

/**
 * PUT with progress via XMLHttpRequest. The browser sets Content-Length from the blob,
 * which must equal the size the URL was signed for; R2 rejects anything else.
 */
export function xhrPut(
  url: string,
  headers: Record<string, string>,
  blob: Blob,
  onProgress: (fraction: number) => void,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new CancelledError());
      return;
    }
    const xhr = new XMLHttpRequest();
    let lastActivity = Date.now();
    let stalled = false;
    const watchdog = setInterval(() => {
      if (Date.now() - lastActivity > STALL_MS) {
        stalled = true;
        xhr.abort();
      }
    }, 5_000);
    const onAbort = () => xhr.abort();
    signal.addEventListener('abort', onAbort);
    const finish = () => {
      clearInterval(watchdog);
      signal.removeEventListener('abort', onAbort);
    };

    xhr.open('PUT', url);
    for (const [name, value] of Object.entries(headers)) {
      if (!FORBIDDEN_HEADERS.has(name.toLowerCase())) xhr.setRequestHeader(name, value);
    }
    xhr.upload.onprogress = (e) => {
      lastActivity = Date.now();
      if (e.lengthComputable && e.total > 0) onProgress(Math.min(1, e.loaded / e.total));
    };
    xhr.onload = () => {
      finish();
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(new PutError(`Storage rejected the upload (HTTP ${xhr.status}).`, xhr.status >= 500));
    };
    xhr.onerror = () => {
      finish();
      reject(new PutError('The upload was interrupted. Check your connection and retry.', true));
    };
    xhr.onabort = () => {
      finish();
      reject(stalled ? new PutError('The upload stalled. Check your connection and retry.', true) : new CancelledError());
    };
    xhr.send(blob);
  });
}

/** Limits progress updates to one per `intervalMs` (plus the final 100%). */
export function throttleProgress(fn: (fraction: number) => void, intervalMs: number, now = () => Date.now()) {
  let last = -Infinity;
  return (fraction: number) => {
    const t = now();
    if (fraction >= 1 || t - last >= intervalMs) {
      last = t;
      fn(fraction);
    }
  };
}
