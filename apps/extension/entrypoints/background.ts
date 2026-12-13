// Background service worker: owns the upload queue (see src/lib/uploads.ts).
//
// The service worker can be stopped by Chrome whenever it's idle, so nothing important
// lives in variables: the queue is in chrome.storage.session and every message re-reads it.

import { browser, type Browser } from 'wxt/browser';
import { clearBlobs, deleteBlob } from '../src/lib/blobStore';
import * as store from '../src/lib/jobStore';
import {
  JOBS_KEY,
  TOKEN_KEY,
  isUploadMessage,
  type NextJobResponse,
  type UploadMessage,
} from '../src/lib/uploads';

const OFFSCREEN_PATH = 'offscreen.html';

export default defineBackground(() => {
  // Writes to the queue are serialized: two messages must never read-modify-write it at once.
  let lock: Promise<unknown> = Promise.resolve();
  function withJobs<T>(fn: (jobs: store.Jobs) => Promise<{ jobs: store.Jobs; result: T }> | { jobs: store.Jobs; result: T }) {
    const run = lock.then(async () => {
      const items = await browser.storage.session.get(JOBS_KEY);
      const before = (items[JOBS_KEY] as store.Jobs | undefined) ?? {};
      const { jobs, result } = await fn(before);
      if (jobs !== before) {
        await browser.storage.session.set({ [JOBS_KEY]: jobs });
        await updateBadge(jobs);
      }
      return result;
    });
    lock = run.catch(() => undefined);
    return run;
  }

  async function updateBadge(jobs: store.Jobs) {
    const active = store.activeCount(jobs);
    await browser.action.setBadgeText({ text: active > 0 ? String(active) : '' });
    if (active > 0) await browser.action.setBadgeBackgroundColor({ color: '#2563eb' });
  }

  async function hasOffscreen(): Promise<boolean> {
    const contexts = await browser.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT' as Browser.runtime.ContextType],
      documentUrls: [browser.runtime.getURL(`/${OFFSCREEN_PATH}`)],
    });
    return contexts.length > 0;
  }

  // Starting and closing the uploader are serialized too, so a close that decided "idle"
  // can't run after an enqueue that relied on the uploader still being there.
  let uploaderLock: Promise<unknown> = Promise.resolve();
  function serialUploader(fn: () => Promise<void>): Promise<void> {
    const run = uploaderLock.then(fn);
    uploaderLock = run.catch(() => undefined);
    return run;
  }

  function ensureUploader(): Promise<void> {
    return serialUploader(async () => {
      if (await hasOffscreen()) {
        // Already running: tell it there is new work. It may be busy; that's fine.
        await browser.runtime.sendMessage({ type: 'uploads/wake' } satisfies UploadMessage).catch(() => undefined);
        return;
      }
      await browser.offscreen.createDocument({
        url: OFFSCREEN_PATH,
        reasons: ['BLOBS' as Browser.offscreen.Reason],
        justification: 'Uploads files the user picked, so uploads keep going after the popup closes.',
      });
    });
  }

  function closeUploaderIfIdle(): Promise<void> {
    return serialUploader(async () => {
      const items = await browser.storage.session.get(JOBS_KEY);
      const jobs = (items[JOBS_KEY] as store.Jobs | undefined) ?? {};
      if (store.activeCount(jobs) > 0) return;
      if (await hasOffscreen()) await browser.offscreen.closeDocument().catch(() => undefined);
    });
  }

  async function handle(msg: UploadMessage): Promise<unknown> {
    switch (msg.type) {
      case 'uploads/enqueue':
        await browser.storage.session.set({ [TOKEN_KEY]: msg.accessToken });
        await withJobs((jobs) => ({ jobs: store.enqueue(jobs, msg.jobs, Date.now()), result: null }));
        await ensureUploader();
        return null;

      case 'uploads/retry':
        await browser.storage.session.set({ [TOKEN_KEY]: msg.accessToken });
        await withJobs((jobs) => ({ jobs: store.retry(jobs, msg.id), result: null }));
        await ensureUploader();
        return null;

      case 'uploads/dismiss': {
        const removed = await withJobs((jobs) => {
          const r = store.dismiss(jobs, msg.ids);
          return { jobs: r.jobs, result: r.removed };
        });
        await Promise.all(removed.map((id) => deleteBlob(id).catch(() => undefined)));
        return null;
      }

      case 'uploads/next':
        // Hands out the oldest queued job and marks it as started, atomically.
        return withJobs<NextJobResponse | null>(async (jobs) => {
          const job = store.nextQueued(jobs);
          if (!job) return { jobs, result: null };
          const token = (await browser.storage.session.get(TOKEN_KEY))[TOKEN_KEY];
          if (typeof token !== 'string') {
            return {
              jobs: store.applyUpdate(jobs, job.id, { status: 'error', error: 'Please sign in again, then retry.' }),
              result: null,
            };
          }
          const started = store.applyUpdate(jobs, job.id, { status: 'uploading', progress: 0 });
          return { jobs: started, result: { job: started[job.id]!, accessToken: token } };
        });

      case 'uploads/update':
        await withJobs((jobs) => ({ jobs: store.applyUpdate(jobs, msg.id, msg.patch), result: null }));
        return null;

      case 'uploads/idle':
        await closeUploaderIfIdle();
        return null;

      case 'uploads/wake':
        return null; // meant for the uploader
    }
  }

  browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (sender.id !== browser.runtime.id || !isUploadMessage(message)) return false;
    handle(message).then(
      (result) => sendResponse(result),
      (err) => {
        console.error('QuickDrop: upload message failed', message.type, err);
        sendResponse(null);
      },
    );
    return true; // keeps the channel open for the async response
  });

  // A browser restart clears session storage; drop files that were waiting with it.
  browser.runtime.onStartup.addListener(() => {
    clearBlobs().catch((err) => console.error('QuickDrop: clearing queued files failed', err));
  });

  // If the service worker restarted while no uploader exists, uploads marked as running
  // can never finish: mark them failed so the user can retry.
  void (async () => {
    if (!(await hasOffscreen())) {
      await withJobs((jobs) => {
        const next = store.failInterrupted(jobs);
        return { jobs: JSON.stringify(next) === JSON.stringify(jobs) ? jobs : next, result: null };
      });
    }
  })().catch((err) => console.error('QuickDrop: startup check failed', err));
});
