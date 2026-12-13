// Offscreen document: the uploader. Chrome keeps it alive while the popup is closed.
// It can only use chrome.runtime, so it talks to the background for jobs and state.

import { createApiClient } from '@quickdrop/api';
import { browser } from 'wxt/browser';
import { deleteBlob, getBlob } from '../../src/lib/blobStore';
import { API_BASE_URL, UPLOAD_CONCURRENCY } from '../../src/lib/config';
import {
  isUploadMessage,
  runUpload,
  throttleProgress,
  xhrPut,
  type NextJobResponse,
  type UploadJob,
  type UploadMessage,
} from '../../src/lib/uploads';

function send(msg: UploadMessage): Promise<unknown> {
  return browser.runtime.sendMessage(msg);
}

let workers = 0;

async function worker() {
  workers++;
  try {
    for (;;) {
      const next = (await send({ type: 'uploads/next' })) as NextJobResponse | null;
      if (!next) return;
      await upload(next);
    }
  } finally {
    workers--;
    if (workers === 0) await send({ type: 'uploads/idle' }).catch(() => undefined);
  }
}

function upload({ job, accessToken }: NextJobResponse): Promise<void> {
  const api = createApiClient({ baseUrl: API_BASE_URL, getAccessToken: async () => accessToken });
  const update = (patch: Partial<UploadJob>) => {
    send({ type: 'uploads/update', id: job.id, patch }).catch((err) => console.error('QuickDrop: update failed', err));
  };
  return runUpload(job, {
    api,
    getBlob,
    deleteBlob,
    put: (url, headers, blob, onProgress) => xhrPut(url, headers, blob, throttleProgress(onProgress, 250)),
    update,
  });
}

function startWorkers() {
  while (workers < UPLOAD_CONCURRENCY) void worker();
}

browser.runtime.onMessage.addListener((message) => {
  if (isUploadMessage(message) && message.type === 'uploads/wake') startWorkers();
  return false;
});

startWorkers();
