// Offscreen document: the uploader. Chrome keeps it alive while the popup is closed.
// It can only use chrome.runtime, so it asks the background for jobs and for a fresh
// access token before every API call, and reports progress back to it.

import { ApiClientError, createApiClient } from '@quickdrop/api';
import { browser } from 'wxt/browser';
import { deleteBlob, getBlob } from '../../src/lib/blobStore';
import { API_BASE_URL, UPLOAD_CONCURRENCY } from '../../src/lib/config';
import { isUploadMessage, runUpload, throttleProgress, xhrPut, type UploadJob, type UploadMessage } from '../../src/lib/uploads';

function send(msg: UploadMessage): Promise<unknown> {
  return browser.runtime.sendMessage(msg);
}

const api = createApiClient({
  baseUrl: API_BASE_URL,
  getAccessToken: async () => {
    const token = await send({ type: 'uploads/token' });
    if (typeof token === 'string') return token;
    if (token && typeof token === 'object') throw new ApiClientError('NETWORK', "Can't reach the sign-in service", 0);
    return null;
  },
});

/** Running uploads by job id, so a cancel can abort the right one. */
const running = new Map<string, AbortController>();
let workers = 0;

async function worker() {
  workers++;
  try {
    for (;;) {
      const job = (await send({ type: 'uploads/next' }).catch(() => null)) as UploadJob | null;
      if (!job) return;
      await upload(job);
    }
  } finally {
    workers--;
    // Sent synchronously when the last worker stops, before any newly woken worker asks
    // for a job, so the background can safely treat "running" jobs as lost.
    if (workers === 0) void send({ type: 'uploads/idle' }).catch(() => undefined);
  }
}

async function upload(job: UploadJob): Promise<void> {
  const controller = new AbortController();
  running.set(job.id, controller);
  const update = async (patch: Partial<UploadJob>) => {
    // Retry once: a lost final update would leave the job looking stuck.
    for (let i = 0; i < 2; i++) {
      try {
        await send({ type: 'uploads/update', id: job.id, runId: job.runId, patch });
        return;
      } catch (err) {
        if (i === 1) console.error('QuickDrop: update failed', err);
      }
    }
  };
  try {
    await runUpload(job, {
      api,
      getBlob,
      deleteBlob,
      put: (url, headers, blob, onProgress, signal) => xhrPut(url, headers, blob, throttleProgress(onProgress, 250), signal),
      update,
      signal: controller.signal,
    });
  } finally {
    running.delete(job.id);
  }
}

function startWorkers() {
  while (workers < UPLOAD_CONCURRENCY) void worker();
}

browser.runtime.onMessage.addListener((message) => {
  if (!isUploadMessage(message)) return false;
  if (message.type === 'uploads/wake') startWorkers();
  if (message.type === 'uploads/abort') running.get(message.id)?.abort();
  return false;
});

startWorkers();
