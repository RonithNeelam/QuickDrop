// Background service worker: owns the upload queue (see src/lib/uploads.ts).
//
// The service worker can be stopped by Chrome whenever it's idle, so nothing important
// lives in variables: the queue is in chrome.storage.session and every message re-reads it.

import { browser, type Browser } from 'wxt/browser';
import { clearBlobs, deleteBlob, listBlobIds } from '../src/lib/blobStore';
import * as store from '../src/lib/jobStore';
import { currentUserId, getAccessToken } from '../src/lib/supabase';
import { JOBS_KEY, isUploadMessage, type UploadJob, type UploadMessage } from '../src/lib/uploads';

const OFFSCREEN_PATH = 'offscreen.html';

export default defineBackground(() => {
  // One lock serializes every change to the queue and every start/stop of the uploader,
  // so no two messages read-modify-write the queue at once, and a "close the idle
  // uploader" decision can't interleave with an enqueue that relies on it.
  let lock: Promise<unknown> = Promise.resolve();
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = lock.then(fn);
    lock = run.catch(() => undefined);
    return run;
  }

  async function readJobs(): Promise<store.Jobs> {
    return ((await browser.storage.session.get(JOBS_KEY))[JOBS_KEY] as store.Jobs | undefined) ?? {};
  }
  async function writeJobs(before: store.Jobs, after: store.Jobs) {
    if (after === before) return;
    await browser.storage.session.set({ [JOBS_KEY]: after });
    const active = store.activeCount(after);
    await browser.action.setBadgeText({ text: active > 0 ? String(active) : '' }).catch(() => undefined);
    if (active > 0) await browser.action.setBadgeBackgroundColor({ color: '#2563eb' }).catch(() => undefined);
  }
  /** Must be called inside `serial`. */
  async function mutate(fn: (jobs: store.Jobs) => store.Jobs | Promise<store.Jobs>): Promise<store.Jobs> {
    const before = await readJobs();
    const after = await fn(before);
    await writeJobs(before, after);
    return after;
  }

  async function hasUploader(): Promise<boolean> {
    const contexts = await browser.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT' as Browser.runtime.ContextType],
      documentUrls: [browser.runtime.getURL(`/${OFFSCREEN_PATH}`)],
    });
    return contexts.length > 0;
  }

  function tellUploader(msg: UploadMessage) {
    return browser.runtime.sendMessage(msg).catch(() => undefined);
  }

  /** Must be called inside `serial`. Starts the uploader, or wakes it if it's running. */
  async function ensureUploader() {
    if (await hasUploader()) {
      await tellUploader({ type: 'uploads/wake' });
      return;
    }
    await browser.offscreen.createDocument({
      url: OFFSCREEN_PATH,
      reasons: ['BLOBS' as Browser.offscreen.Reason],
      justification: 'Uploads files the user picked, so uploads keep going after the popup closes.',
    });
  }

  async function closeUploader() {
    if (await hasUploader()) await browser.offscreen.closeDocument().catch(() => undefined);
  }

  async function handle(msg: UploadMessage): Promise<unknown> {
    const now = Date.now();
    switch (msg.type) {
      case 'uploads/enqueue':
        return serial(async () => {
          await mutate((jobs) => store.enqueue(jobs, msg.jobs, now));
          await ensureUploader();
          return null;
        });

      case 'uploads/retry':
        return serial(async () => {
          await mutate((jobs) => store.retry(jobs, msg.id, now));
          await ensureUploader();
          return null;
        });

      case 'uploads/cancel':
        return serial(async () => {
          const before = await readJobs();
          await mutate((jobs) => store.fail(jobs, msg.id, 'Cancelled.', now));
          // A running upload is stopped; the uploader rolls back the file record.
          if (before[msg.id] && before[msg.id]!.status !== 'queued') await tellUploader({ type: 'uploads/abort', id: msg.id });
          return null;
        });

      case 'uploads/dismiss':
        return serial(async () => {
          let removed: string[] = [];
          await mutate((jobs) => {
            const r = store.dismiss(jobs, msg.ids);
            removed = r.removed;
            return r.jobs;
          });
          await Promise.all(removed.map((id) => deleteBlob(id).catch(() => undefined)));
          return null;
        });

      case 'uploads/resume':
        return serial(async () => {
          if (store.hasQueued(await readJobs())) await ensureUploader();
          return null;
        });

      case 'uploads/reset':
        // Sign-out: nothing queued by this account may run after it.
        return serial(async () => {
          await closeUploader(); // aborts any running upload
          await mutate(() => ({}));
          await clearBlobs().catch(() => undefined);
          return null;
        });

      case 'uploads/next':
        // Hands out the oldest queued job of the signed-in account, marked as started.
        return serial(async () => {
          let claimed: UploadJob | null = null;
          await mutate(async (jobs) => {
            let next = jobs;
            const userId = await currentUserId().catch(() => undefined);
            if (userId === undefined) return next; // offline: leave the queue alone for now
            for (let job = store.nextQueued(next); job; job = store.nextQueued(next)) {
              if (job.ownerId !== userId) {
                next = store.fail(next, job.id, 'Signed out before this file was uploaded.', now);
                continue;
              }
              next = store.claim(next, job.id, now);
              claimed = next[job.id]!;
              break;
            }
            return next;
          });
          return claimed;
        });

      case 'uploads/token':
        // A fresh token for every API call, so long queues outlive the 1-hour token.
        // `{ offline: true }` lets the uploader retry instead of treating it as signed out.
        return getAccessToken().catch(() => ({ offline: true }));

      case 'uploads/update':
        return serial(async () => {
          await mutate((jobs) => store.applyUpdate(jobs, msg.id, msg.runId, msg.patch, now));
          return null;
        });

      case 'uploads/idle':
        // The uploader has no upload in progress. Jobs still marked running were lost
        // (e.g. a reply that never arrived): mark them failed. Then either give it the
        // remaining queue or close it.
        return serial(async () => {
          const jobs = await mutate((j) => store.failOrphans(j, now));
          if (store.hasQueued(jobs) && (await currentUserId().catch(() => undefined)) !== undefined) await ensureUploader();
          else await closeUploader();
          return null;
        });

      case 'uploads/wake':
      case 'uploads/abort':
        return null; // meant for the uploader
    }
  }

  browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (sender.id !== browser.runtime.id || !isUploadMessage(message)) return false;
    handle(message).then(
      (result) => sendResponse(result ?? null),
      (err) => {
        console.error('QuickDrop: upload message failed', message.type, err);
        sendResponse(null);
      },
    );
    return true; // keeps the channel open for the async response
  });

  /** Deletes stored files that no job refers to (e.g. after an extension update). */
  async function sweepBlobs() {
    const jobs = await readJobs();
    const ids = await listBlobIds();
    await Promise.all(ids.filter((id) => !jobs[id]).map((id) => deleteBlob(id)));
  }

  browser.runtime.onStartup.addListener(() => {
    void serial(sweepBlobs).catch((err) => console.error('QuickDrop: clearing queued files failed', err));
  });
  browser.runtime.onInstalled.addListener(() => {
    void serial(sweepBlobs).catch((err) => console.error('QuickDrop: clearing queued files failed', err));
  });

  // The service worker (re)started. If no uploader exists, jobs marked running can never
  // finish: mark them failed. Queued jobs get a new uploader.
  void serial(async () => {
    if (await hasUploader()) return;
    const jobs = await mutate((j) => store.failOrphans(j, Date.now()));
    if (store.hasQueued(jobs)) await ensureUploader();
  }).catch((err) => console.error('QuickDrop: startup check failed', err));
});
