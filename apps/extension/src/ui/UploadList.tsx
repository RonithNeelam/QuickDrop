import type { Jobs } from '../lib/jobStore';
import { formatBytes } from '../lib/format';
import { isFinished, type UploadJob } from '../lib/uploads';
import { CloseIcon, RetryIcon } from './icons';

const STATUS_TEXT: Record<UploadJob['status'], string> = {
  queued: 'Waiting…',
  uploading: 'Uploading',
  finishing: 'Finishing…',
  done: 'Uploaded',
  error: 'Failed',
};

interface Props {
  jobs: Jobs;
  onRetry(id: string): void;
  onCancel(id: string): void;
  onDismiss(ids: string[]): void;
}

/** Uploads in progress (and recently finished/failed ones until dismissed). */
export function UploadList({ jobs, onRetry, onCancel, onDismiss }: Props) {
  const list = Object.values(jobs).sort((a, b) => a.createdAt - b.createdAt);
  if (list.length === 0) return null;
  const finished = list.filter(isFinished).map((j) => j.id);

  return (
    <section aria-label="Uploads" className="border-b border-neutral-200 px-3 py-2 dark:border-neutral-800">
      <div className="mb-1 flex items-center justify-between text-xs text-neutral-500 dark:text-neutral-400">
        <span>Uploads</span>
        {finished.length > 0 && (
          <button type="button" onClick={() => onDismiss(finished)} className="hover:underline">
            Clear finished
          </button>
        )}
      </div>
      <ul className="flex max-h-36 flex-col gap-1.5 overflow-y-auto">
        {list.map((job) => (
          <li key={job.id} className="text-xs">
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate" title={job.name}>
                {job.name}
              </span>
              <span
                className={
                  job.status === 'error'
                    ? 'text-red-600 dark:text-red-400'
                    : job.status === 'done'
                      ? 'text-green-700 dark:text-green-400'
                      : 'text-neutral-500 dark:text-neutral-400'
                }
              >
                {job.status === 'uploading'
                  ? `${Math.round(job.progress * 100)}% of ${formatBytes(job.sizeBytes)}`
                  : STATUS_TEXT[job.status]}
              </span>
              {job.status === 'error' && (
                <button type="button" aria-label={`Retry ${job.name}`} title="Retry" onClick={() => onRetry(job.id)} className="rounded p-0.5 hover:bg-neutral-200 dark:hover:bg-neutral-700">
                  <RetryIcon className="h-3.5 w-3.5" />
                </button>
              )}
              {!isFinished(job) && (
                <button type="button" aria-label={`Cancel ${job.name}`} title="Cancel" onClick={() => onCancel(job.id)} className="rounded p-0.5 hover:bg-neutral-200 dark:hover:bg-neutral-700">
                  <CloseIcon className="h-3.5 w-3.5" />
                </button>
              )}
              {isFinished(job) && (
                <button type="button" aria-label={`Dismiss ${job.name}`} title="Dismiss" onClick={() => onDismiss([job.id])} className="rounded p-0.5 hover:bg-neutral-200 dark:hover:bg-neutral-700">
                  <CloseIcon className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
            {!isFinished(job) && (
              <div
                className="mt-1 h-1 overflow-hidden rounded bg-neutral-200 dark:bg-neutral-800"
                role="progressbar"
                aria-label={`${job.name} upload progress`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(job.progress * 100)}
              >
                <div className="h-full bg-blue-600 transition-[width]" style={{ width: `${Math.max(2, job.progress * 100)}%` }} />
              </div>
            )}
            {job.status === 'error' && job.error && <p className="mt-0.5 text-red-600 dark:text-red-400">{job.error}</p>}
          </li>
        ))}
      </ul>
    </section>
  );
}
