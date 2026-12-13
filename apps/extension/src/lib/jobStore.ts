// The upload job list, kept in chrome.storage.session by the background service worker.
// Pure transitions live here so they can be unit tested without Chrome.

import { isFinished, type NewUploadJob, type UploadJob } from './uploads';

export type Jobs = Record<string, UploadJob>;

export function enqueue(jobs: Jobs, added: NewUploadJob[], now: number): Jobs {
  const next = { ...jobs };
  for (const j of added) {
    next[j.id] = { ...j, status: 'queued', progress: 0, createdAt: now };
  }
  return next;
}

/** Oldest queued job, or undefined. */
export function nextQueued(jobs: Jobs): UploadJob | undefined {
  return Object.values(jobs)
    .filter((j) => j.status === 'queued')
    .sort((a, b) => a.createdAt - b.createdAt)[0];
}

/** Applies an uploader update. Ignores updates for unknown jobs and for jobs already finished. */
export function applyUpdate(jobs: Jobs, id: string, patch: Partial<UploadJob>): Jobs {
  const job = jobs[id];
  if (!job) return jobs;
  // A finished job only changes through retry/dismiss, never through a late progress event.
  if (isFinished(job) && patch.status === undefined) return jobs;
  return { ...jobs, [id]: { ...job, ...patch, id } };
}

/** Puts a failed job back in the queue. */
export function retry(jobs: Jobs, id: string): Jobs {
  const job = jobs[id];
  if (!job || job.status !== 'error') return jobs;
  return { ...jobs, [id]: { ...job, status: 'queued', progress: 0, error: undefined, fileId: undefined } };
}

/** Removes finished jobs (done or failed) from the list. Running jobs are kept. */
export function dismiss(jobs: Jobs, ids: string[]): { jobs: Jobs; removed: string[] } {
  const next = { ...jobs };
  const removed: string[] = [];
  for (const id of ids) {
    const job = next[id];
    if (job && isFinished(job)) {
      delete next[id];
      removed.push(id);
    }
  }
  return { jobs: next, removed };
}

/** Jobs that were uploading when the uploader went away are marked failed (retryable). */
export function failInterrupted(jobs: Jobs): Jobs {
  const next = { ...jobs };
  for (const job of Object.values(next)) {
    if (job.status === 'uploading' || job.status === 'finishing') {
      next[job.id] = { ...job, status: 'error', error: 'The upload was interrupted. Retry it.' };
    }
  }
  return next;
}

export function activeCount(jobs: Jobs): number {
  return Object.values(jobs).filter((j) => !isFinished(j)).length;
}
