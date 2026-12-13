// IndexedDB store for files waiting to upload.
//
// Why: the popup can close at any moment, but uploads must keep going. Blobs can't be
// sent in extension messages (they're JSON), so the popup saves each file here under its
// job id, and the offscreen uploader (same extension origin, same database) reads it.
// Entries are deleted when the upload finishes or is dismissed, on sign-out, and on browser
// start / extension update for any entry no job refers to.

const DB_NAME = 'quickdrop';
const STORE = 'pending-uploads';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Could not open IndexedDB'));
  });
}

async function run<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      // Resolve on commit, not on request success, so a write is durable before we report it.
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    });
  } finally {
    db.close();
  }
}

export function putBlob(id: string, blob: Blob): Promise<IDBValidKey> {
  return run('readwrite', (s) => s.put(blob, id));
}

export async function getBlob(id: string): Promise<Blob | null> {
  const value = await run<unknown>('readonly', (s) => s.get(id));
  return value instanceof Blob ? value : null;
}

export function deleteBlob(id: string): Promise<undefined> {
  return run('readwrite', (s) => s.delete(id));
}

export async function listBlobIds(): Promise<string[]> {
  const keys = await run<IDBValidKey[]>('readonly', (s) => s.getAllKeys());
  return keys.filter((k): k is string => typeof k === 'string');
}

export function clearBlobs(): Promise<undefined> {
  return run('readwrite', (s) => s.clear());
}
