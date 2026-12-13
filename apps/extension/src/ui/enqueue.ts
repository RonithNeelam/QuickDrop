import type { ExpiryOption } from '@quickdrop/shared';
import { browser } from 'wxt/browser';
import { putBlob } from '../lib/blobStore';
import { getAccessToken } from '../lib/supabase';
import { precheckFile, type NewUploadJob, type UploadMessage } from '../lib/uploads';

/** The uploader gets a token that stays valid for a while, since it can't refresh it. */
const UPLOAD_TOKEN_MIN_VALIDITY_MS = 10 * 60 * 1000;

/**
 * Queues files for background upload. Returns messages for files that were rejected
 * up front (too large, empty); the rest are handed to the background uploader.
 */
export async function enqueueFiles(files: File[], expiry: ExpiryOption): Promise<string[]> {
  const problems: string[] = [];
  const accepted: Array<{ file: File; job: NewUploadJob }> = [];
  for (const file of files) {
    const problem = precheckFile(file, expiry);
    if (problem) {
      problems.push(problem);
      continue;
    }
    accepted.push({
      file,
      job: {
        id: crypto.randomUUID(),
        name: file.name || 'pasted-file',
        mimeType: file.type || 'application/octet-stream',
        sizeBytes: file.size,
        expiry,
      },
    });
  }
  if (accepted.length === 0) return problems;

  const accessToken = await getAccessToken(UPLOAD_TOKEN_MIN_VALIDITY_MS);
  if (!accessToken) return [...problems, 'Your session expired. Please sign in again.'];

  // Save every file before telling the background, so the uploader always finds it.
  await Promise.all(accepted.map(({ file, job }) => putBlob(job.id, file)));
  const msg: UploadMessage = { type: 'uploads/enqueue', jobs: accepted.map((a) => a.job), accessToken };
  await browser.runtime.sendMessage(msg);
  return problems;
}

export async function retryUpload(id: string): Promise<string | null> {
  const accessToken = await getAccessToken(UPLOAD_TOKEN_MIN_VALIDITY_MS);
  if (!accessToken) return 'Your session expired. Please sign in again.';
  await browser.runtime.sendMessage({ type: 'uploads/retry', id, accessToken } satisfies UploadMessage);
  return null;
}

export async function dismissUploads(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await browser.runtime.sendMessage({ type: 'uploads/dismiss', ids } satisfies UploadMessage);
}
