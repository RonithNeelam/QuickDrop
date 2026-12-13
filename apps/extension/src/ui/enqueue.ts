import type { ExpiryOption } from '@quickdrop/shared';
import { browser } from 'wxt/browser';
import { putBlob } from '../lib/blobStore';
import { userMessage } from '../lib/errors';
import { currentUserId } from '../lib/supabase';
import { precheckFile, uploadName, type UploadMessage } from '../lib/uploads';

/**
 * Queues files for background upload. Returns messages for files that were rejected
 * (too large, empty, couldn't be saved); the rest are handed to the background uploader.
 *
 * Each file is queued as soon as it's saved, so if the popup closes partway through a
 * big drop, the files saved so far still upload.
 */
export async function enqueueFiles(files: File[], expiry: ExpiryOption): Promise<string[]> {
  const problems: string[] = [];
  const ownerId = await currentUserId();
  if (!ownerId) return ['Your session expired. Please sign in again.'];

  for (const file of files) {
    const problem = precheckFile(file, expiry);
    if (problem) {
      problems.push(problem);
      continue;
    }
    const job = {
      id: crypto.randomUUID(),
      ownerId,
      name: uploadName(file),
      mimeType: file.type || 'application/octet-stream',
      sizeBytes: file.size,
      expiry,
    };
    try {
      await putBlob(job.id, file);
    } catch (err) {
      problems.push(`"${job.name}" couldn't be saved for upload (${userMessage(err)}).`);
      continue;
    }
    await browser.runtime.sendMessage({ type: 'uploads/enqueue', jobs: [job] } satisfies UploadMessage);
  }
  return problems;
}

function send(msg: UploadMessage) {
  return browser.runtime.sendMessage(msg);
}

export const retryUpload = (id: string) => send({ type: 'uploads/retry', id });
export const cancelUpload = (id: string) => send({ type: 'uploads/cancel', id });
export const resumeUploads = () => send({ type: 'uploads/resume' });
export async function dismissUploads(ids: string[]): Promise<void> {
  if (ids.length > 0) await send({ type: 'uploads/dismiss', ids });
}
/** Sign-out: drop this account's queue (running uploads are stopped). */
export const resetUploads = () => send({ type: 'uploads/reset' });
