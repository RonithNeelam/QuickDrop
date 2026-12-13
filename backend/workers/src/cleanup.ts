import type { Services } from './ports.ts';

export interface CleanupOptions {
  /** Rows per batch; R2 deletes at most 1000 keys per call. */
  batchSize: number;
  /** Cap per run so one invocation stays well inside Worker time limits. */
  maxBatches: number;
  /**
   * Pending uploads and tombstones older than this are removed. Must exceed the
   * upload URL lifetime (15 min) and /complete's deadline (20 min).
   */
  pendingGraceSeconds: number;
}

export const DEFAULT_CLEANUP: CleanupOptions = { batchSize: 500, maxBatches: 20, pendingGraceSeconds: 30 * 60 };

export interface CleanupResult {
  deleted: number;
  failed: boolean;
}

/**
 * Deletes expired files and abandoned uploads: R2 objects first, then their rows.
 * Safe to rerun at any time: a row is only removed after its object is gone,
 * and R2 deletes of missing keys succeed, so a failure at any step just leaves
 * the rows for the next run to retry.
 */
export async function runCleanup(
  svc: Pick<Services, 'files' | 'store'>,
  opts: CleanupOptions = DEFAULT_CLEANUP,
): Promise<CleanupResult> {
  if (opts.batchSize < 1 || opts.batchSize > 1000) throw new Error('batchSize must be 1-1000');
  let deleted = 0;

  for (let batch = 0; batch < opts.maxBatches; batch++) {
    const rows = await svc.files.dueForCleanup(opts.batchSize, opts.pendingGraceSeconds);
    if (rows.length === 0) break;

    try {
      await svc.store.delete(rows.map((r) => r.r2_key));
      await svc.files.deleteByIds(rows.map((r) => r.id));
    } catch (err) {
      // Stop this run instead of looping on the same rows; the next cron tick retries.
      console.error('cleanup batch failed', { batch, size: rows.length, err });
      return { deleted, failed: true };
    }

    deleted += rows.length;
    if (rows.length < opts.batchSize) break;
  }
  return { deleted, failed: false };
}
