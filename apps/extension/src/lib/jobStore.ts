// The upload job list, kept in chrome.storage.session by the background service worker.
// Pure transitions live here so they can be unit tested without Chrome.

import { isFinished, type NewUploadJob, type UploadJob } from './uploads';

export type Jobs = Record<string, UploadJob>;

const isRunning = (j: UploadJob) => j.status === 'uploading' || j.status === 'finishing';

export function enqueue(jobs: Jobs, added: NewUploadJob[], now: number): Jobs {
  const next = { ...jobs };
  for (const j of added) {
    if (next[j.id]) continue; // never reset a job that already exists
    next[j.id] = { ...j, status: 'queued', progress: 0, runId: 0, fileId: null, createdAt: now, updatedAt: now };
  }
  return next;
}

/** Oldest queued job, or undefined. */
export function nextQueued(jobs: Jobs): UploadJob | undefined {
  return Object.values(jobs)
    .filter((j) => j.status === 'queued')
    .sort((a, b) => a.createdAt - b.createdAt)[0];
}

/** Marks a queued job as started with a new run id. Returns the same object if not queued. */
export function claim(jobs: Jobs, id: string, now: number): Jobs {
  const job = jobs[id];
  if (!job || job.status !== 'queued') return jobs;
  return { ...jobs, [id]: { ...job, status: 'uploading', progress: 0, runId: job.runId + 1, updatedAt: now } };
}

/**
 * Applies an uploader update. Ignored when the job is unknown, already finished
 * (cancelled, failed or done), or the update comes from an older run of the job.
 */
export function applyUpdate(jobs: Jobs, id: string, runId: number, patch: Partial<UploadJob>, now: number): Jobs {
  const job = jobs[id];
  if (!job || job.runId !== runId || !isRunning(job)) return jobs;
  const { id: _id, ownerId: _o, runId: _r, ...safe } = patch;
  return { ...jobs, [id]: { ...job, ...safe, updatedAt: now } };
}

export function fail(jobs: Jobs, id: string, error: string, now: number): Jobs {
  const job = jobs[id];
  if (!job || isFinished(job)) return jobs;
  return { ...jobs, [id]: { ...job, status: 'error', error, fileId: null, updatedAt: now } };
}

/** Puts a failed job back in the queue. */
export function retry(jobs: Jobs, id: string, now: number): Jobs {
  const job = jobs[id];
  if (!job || job.status !== 'error') return jobs;
  return { ...jobs, [id]: { ...job, status: 'queued', progress: 0, error: undefined, fileId: null, updatedAt: now } };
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

/**
 * Running jobs that nobody is running any more (the uploader went away or reported
 * it has no work in progress) are marked failed, so they can be retried.
 */
export function failOrphans(jobs: Jobs, now: number): Jobs {
  let next = jobs;
  for (const job of Object.values(jobs)) {
    if (isRunning(job)) next = fail(next, job.id, 'The upload was interrupted. Retry it.', now);
  }
  return next;
}

export function activeCount(jobs: Jobs): number {
  return Object.values(jobs).filter((j) => !isFinished(j)).length;
}

export function hasQueued(jobs: Jobs): boolean {
  return Object.values(jobs).some((j) => j.status === 'queued');
}
