// Background uploads: job model, messages between extension contexts, and the upload steps.
//
// Who does what:
// - popup / inbox page: saves each file in IndexedDB, then sends `uploads/enqueue`.
// - background service worker: owns the job list (chrome.storage.session), hands jobs to
//   the uploader one at a time, sets the badge, and closes the uploader when idle.
// - offscreen document: the uploader. It survives the popup closing and can use
//   XMLHttpRequest, which (unlike fetch) reports upload progress.
// Pages watch the job list through storage change events.

import type { ApiClient } from '@quickdrop/api';
import type { ExpiryOption } from '@quickdrop/shared';
import { validateCreateUpload } from '@quickdrop/validation';
import { userMessage } from './errors';

export type UploadStatus = 'queued' | 'uploading' | 'finishing' | 'done' | 'error';

export interface UploadJob {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  expiry: ExpiryOption;
  status: UploadStatus;
  /** 0..1, bytes sent to storage. */
  progress: number;
  /** Set once the API created the file record. */
  fileId?: string;
  error?: string;
  createdAt: number;
}

export type NewUploadJob = Pick<UploadJob, 'id' | 'name' | 'mimeType' | 'sizeBytes' | 'expiry'>;

/** chrome.storage.session keys (in memory, cleared when the browser closes). */
export const JOBS_KEY = 'uploads';
export const TOKEN_KEY = 'uploadToken';

export type UploadMessage =
  | { type: 'uploads/enqueue'; jobs: NewUploadJob[]; accessToken: string }
  | { type: 'uploads/retry'; id: string; accessToken: string }
  | { type: 'uploads/dismiss'; ids: string[] }
  | { type: 'uploads/next' }
  | { type: 'uploads/update'; id: string; patch: Partial<UploadJob> }
  | { type: 'uploads/idle' }
  | { type: 'uploads/wake' };

export interface NextJobResponse {
  job: UploadJob;
  accessToken: string;
}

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

/**
 * Checks a file before it is queued, with the same rules the API uses, so obvious
 * problems (too big, empty) show up instantly instead of after a round trip.
 * Returns an error message, or `null` if the file can be queued.
 */
export function precheckFile(file: { name: string; type: string; size: number }, expiry: ExpiryOption): string | null {
  if (file.size === 0) return `"${file.name}" is empty.`;
  const result = validateCreateUpload({ name: file.name, mimeType: file.type, sizeBytes: file.size, expiry });
  if (result.ok) return null;
  if (result.code === 'FILE_TOO_LARGE') return `"${file.name}" is too large (limit 100 MB per file).`;
  return `"${file.name}": ${result.message}`;
}

export interface UploadDeps {
  api: Pick<ApiClient, 'createUpload' | 'completeUpload' | 'deleteFile'>;
  getBlob(id: string): Promise<Blob | null>;
  deleteBlob(id: string): Promise<unknown>;
  /** PUT the bytes to the presigned URL. Must reject on any non-2xx response. */
  put(url: string, headers: Record<string, string>, blob: Blob, onProgress: (fraction: number) => void): Promise<void>;
  update(patch: Partial<UploadJob>): void;
}

/**
 * Runs one upload: create the file record (reserves quota) → PUT bytes to R2 → complete.
 * Never throws; the outcome is reported through `update`.
 * On failure after the record exists, the record is deleted so the reserved quota frees
 * up immediately. The stored blob is kept on failure (for retry) and removed on success.
 */
export async function runUpload(job: UploadJob, deps: UploadDeps): Promise<void> {
  let fileId: string | undefined;
  try {
    const blob = await deps.getBlob(job.id);
    if (!blob) throw new Error('This file is no longer available. Add it again.');

    deps.update({ status: 'uploading', progress: 0, error: undefined, fileId: undefined });
    const created = await deps.api.createUpload({
      name: job.name,
      mimeType: job.mimeType,
      sizeBytes: blob.size,
      expiry: job.expiry,
    });
    fileId = created.file.id;
    deps.update({ fileId });

    await deps.put(created.uploadUrl, created.uploadHeaders, blob, (fraction) => deps.update({ progress: fraction }));

    deps.update({ status: 'finishing', progress: 1 });
    await deps.api.completeUpload(fileId);
    fileId = undefined; // the file is ready; nothing to roll back any more

    deps.update({ status: 'done', progress: 1 });
    await deps.deleteBlob(job.id).catch(() => undefined);
  } catch (err) {
    if (fileId) await deps.api.deleteFile(fileId).catch(() => undefined);
    deps.update({ status: 'error', error: userMessage(err), fileId: undefined });
  }
}

/** Headers the browser sets itself; XMLHttpRequest refuses to set them. */
const FORBIDDEN_HEADERS = new Set(['content-length', 'host', 'connection']);

/**
 * PUT with progress via XMLHttpRequest. The browser sets Content-Length from the blob,
 * which must equal the size the URL was signed for; R2 rejects anything else.
 */
export function xhrPut(
  url: string,
  headers: Record<string, string>,
  blob: Blob,
  onProgress: (fraction: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    for (const [name, value] of Object.entries(headers)) {
      if (!FORBIDDEN_HEADERS.has(name.toLowerCase())) xhr.setRequestHeader(name, value);
    }
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) onProgress(Math.min(1, e.loaded / e.total));
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(new Error(`Storage rejected the upload (HTTP ${xhr.status}).`));
    };
    xhr.onerror = () => reject(new Error('The upload was interrupted. Check your connection and retry.'));
    xhr.onabort = () => reject(new Error('The upload was cancelled.'));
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
