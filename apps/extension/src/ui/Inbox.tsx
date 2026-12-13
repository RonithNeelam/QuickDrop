import { ApiClientError } from '@quickdrop/api';
import { EXPIRY_OPTIONS, type ExpiryOption, type FileRecord } from '@quickdrop/shared';
import { LIMITS } from '@quickdrop/validation';
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import { browser } from 'wxt/browser';
import { api } from '../lib/api';
import { userMessage } from '../lib/errors';
import { FILE_KIND_LABELS, FILE_KINDS, applyView, fileKind, formatBytes, totalBytes, type InboxView } from '../lib/format';
import { DEFAULT_EXPIRY, getDefaultExpiry, registerDeviceIfDue, setDefaultExpiry } from '../lib/settings';
import type { AppMode } from './App';
import { cancelUpload, dismissUploads, enqueueFiles, resumeUploads, retryUpload } from './enqueue';
import { FileRow, getUrl } from './FileRow';
import { useNow, useOnline, useUploadJobs } from './hooks';
import { ExpandIcon, Logo, RefreshIcon, UploadIcon } from './icons';
import { PreviewModal } from './PreviewModal';
import { UploadList } from './UploadList';

const EXPIRY_LABELS: Record<ExpiryOption, string> = {
  '15m': '15 minutes',
  '1h': '1 hour',
  '24h': '24 hours',
  '7d': '7 days',
  '30d': '30 days',
  never: 'Until deleted',
};

interface Props {
  mode: AppMode;
  email: string;
  onSignOut(): Promise<void>;
}

export function Inbox({ mode, email, onSignOut }: Props) {
  const [files, setFiles] = useState<FileRecord[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string[]>([]);
  const [view, setView] = useState<InboxView>({ query: '', kind: 'all', sort: 'newest' });
  const [expiry, setExpiry] = useState<ExpiryOption>(DEFAULT_EXPIRY);
  const [dragging, setDragging] = useState(false);
  const [preview, setPreview] = useState<{ file: FileRecord; url: string } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const online = useOnline();
  const jobs = useUploadJobs();

  const fast = (files ?? []).some((f) => f.expiresAt !== null && Date.parse(f.expiresAt) - Date.now() < 60 * 60 * 1000);
  const now = useNow(fast);

  const signOutIfUnauthorized = useCallback(
    async (err: unknown) => {
      if (err instanceof ApiClientError && err.code === 'UNAUTHORIZED') {
        await onSignOut();
        return true;
      }
      return false;
    },
    [onSignOut],
  );

  // Only the newest list request may update the list (an older, slower one would bring
  // back stale rows), and files deleted here stay hidden even if a list from before the
  // delete arrives late.
  const requestSeq = useRef(0);
  const deletedIds = useRef(new Set<string>());
  const refresh = useCallback(async () => {
    const seq = ++requestSeq.current;
    setLoading(true);
    try {
      const listed = await api.listAllFiles();
      if (seq !== requestSeq.current) return;
      setFiles(listed.filter((f) => !deletedIds.current.has(f.id)));
      setError(null);
    } catch (err) {
      if (seq !== requestSeq.current) return;
      if (!(await signOutIfUnauthorized(err))) setError(userMessage(err));
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [signOutIfUnauthorized]);

  // Load on open, and again when the page comes back into view or the network returns.
  useEffect(() => {
    void refresh();
    getDefaultExpiry().then(setExpiry);
    registerDeviceIfDue().catch((err) => console.warn('QuickDrop: device registration failed', err));
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    // Back online: reload, and restart uploads that were waiting for the network.
    const onOnline = () => {
      void refresh();
      void resumeUploads().catch(() => undefined);
    };
    void resumeUploads().catch(() => undefined);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onOnline);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onOnline);
    };
  }, [refresh]);

  // Finished uploads carry their file record: add them to the list directly instead of
  // re-listing the inbox (keeps API calls low when many files finish at once).
  useEffect(() => {
    const finished = Object.values(jobs).flatMap((j) => (j.status === 'done' && j.file ? [j.file] : []));
    if (finished.length === 0) return;
    setFiles((prev) => {
      if (prev === null) return prev; // the first list load will include them
      const known = new Set(prev.map((f) => f.id));
      const added = finished.filter((f) => !known.has(f.id) && !deletedIds.current.has(f.id));
      return added.length > 0 ? [...added, ...prev] : prev;
    });
  }, [jobs]);

  const addFiles = useCallback(
    async (list: File[]) => {
      if (list.length === 0) return;
      try {
        setNotice(await enqueueFiles(list, expiry));
      } catch (err) {
        setNotice([userMessage(err)]);
      }
    },
    [expiry],
  );

  // Paste files from the clipboard anywhere in the popup/page.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const pasted = Array.from(e.clipboardData?.files ?? []);
      if (pasted.length > 0) {
        e.preventDefault();
        void addFiles(pasted);
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [addFiles]);

  function chooseFiles() {
    if (mode === 'page') {
      inputRef.current?.click();
      return;
    }
    // Chrome closes the popup as soon as the system file dialog takes focus, which would
    // lose the selection. So the popup opens the inbox in its own small window instead.
    void browser.windows.create({ url: browser.runtime.getURL('/inbox.html'), type: 'popup', width: 440, height: 640 });
    window.close();
  }

  function onDrop(e: DragEvent) {
    e.preventDefault();
    setDragging(false);
    void addFiles(Array.from(e.dataTransfer.files));
  }

  async function handlePreview(file: FileRecord) {
    try {
      const res = await getUrl(file.id, 'inline');
      if (res.disposition !== 'inline') {
        // Risky types (HTML, SVG, scripts) are never shown inline; download instead.
        await handleDownload(file);
      } else if (fileKind(file.mimeType) === 'image') {
        setPreview({ file, url: res.url });
      } else {
        await browser.tabs.create({ url: res.url });
      }
    } catch (err) {
      if (!(await signOutIfUnauthorized(err))) setNotice([userMessage(err)]);
    }
  }

  async function handleDownload(file: FileRecord) {
    try {
      const res = await getUrl(file.id, 'attachment');
      // The response is sent with Content-Disposition: attachment, so navigating to it
      // starts a download and the page stays where it is.
      const a = document.createElement('a');
      a.href = res.url;
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (err) {
      if (!(await signOutIfUnauthorized(err))) setNotice([userMessage(err)]);
    }
  }

  async function handleDelete(file: FileRecord) {
    const removeRow = () => {
      deletedIds.current.add(file.id);
      setFiles((prev) => (prev ?? []).filter((f) => f.id !== file.id));
    };
    try {
      await api.deleteFile(file.id);
      removeRow();
    } catch (err) {
      if (err instanceof ApiClientError && err.code === 'NOT_FOUND') {
        removeRow();
      } else if (!(await signOutIfUnauthorized(err))) {
        setNotice([userMessage(err)]);
      }
    }
  }

  const visible = useMemo(() => applyView(files ?? [], view, now), [files, view, now]);
  const used = totalBytes(files ?? []);
  const usedFraction = Math.min(1, used / LIMITS.maxTotalBytes);

  return (
    <div
      className="relative flex h-full flex-col bg-white text-neutral-900 dark:bg-neutral-900 dark:text-neutral-100"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target || !e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={onDrop}
    >
      <header className="flex items-center gap-2 border-b border-neutral-200 px-3 py-2 dark:border-neutral-800">
        <Logo className="h-6 w-6" />
        <h1 className="flex-1 text-sm font-semibold">QuickDrop</h1>
        <button type="button" aria-label="Refresh" title="Refresh" onClick={() => void refresh()} className="rounded p-1.5 text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800">
          <RefreshIcon className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
        </button>
        {mode === 'popup' && (
          <button
            type="button"
            aria-label="Open in a tab"
            title="Open in a tab"
            onClick={() => void browser.tabs.create({ url: browser.runtime.getURL('/inbox.html') })}
            className="rounded p-1.5 text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800"
          >
            <ExpandIcon />
          </button>
        )}
        <details className="relative">
          <summary className="cursor-pointer list-none rounded px-1.5 py-1 text-xs text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800">Account</summary>
          <div className="absolute right-0 z-10 mt-1 w-56 rounded-md border border-neutral-200 bg-white p-2 text-xs shadow-lg dark:border-neutral-700 dark:bg-neutral-800">
            <p className="truncate text-neutral-500 dark:text-neutral-400" title={email}>
              {email}
            </p>
            <button type="button" onClick={() => void onSignOut()} className="mt-2 w-full rounded px-2 py-1 text-left hover:bg-neutral-100 dark:hover:bg-neutral-700">
              Sign out
            </button>
          </div>
        </details>
      </header>

      {!online && (
        <p role="status" className="bg-amber-100 px-3 py-1.5 text-xs text-amber-900 dark:bg-amber-900/40 dark:text-amber-200">
          You're offline. The list may be out of date.
        </p>
      )}

      <div className="flex items-center gap-2 border-b border-neutral-200 px-3 py-2 dark:border-neutral-800">
        <button type="button" onClick={chooseFiles} className="flex items-center gap-1.5 rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700">
          <UploadIcon /> Upload
        </button>
        <input
          ref={inputRef}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            void addFiles(Array.from(e.target.files ?? []));
            e.target.value = '';
          }}
        />
        <label className="ml-auto flex items-center gap-1 text-xs text-neutral-500 dark:text-neutral-400">
          Keep for
          <select
            value={expiry}
            onChange={(e) => {
              const value = e.target.value as ExpiryOption;
              setExpiry(value);
              void setDefaultExpiry(value);
            }}
            className="rounded border border-neutral-300 bg-transparent px-1 py-1 text-xs text-neutral-900 dark:border-neutral-700 dark:text-neutral-100"
          >
            {EXPIRY_OPTIONS.map((o) => (
              <option key={o} value={o}>
                {EXPIRY_LABELS[o]}
              </option>
            ))}
          </select>
        </label>
      </div>

      {notice.length > 0 && (
        <div role="alert" className="flex items-start gap-2 bg-red-50 px-3 py-1.5 text-xs text-red-700 dark:bg-red-950/50 dark:text-red-300">
          <ul className="flex-1">
            {notice.map((n, i) => (
              <li key={i}>{n}</li>
            ))}
          </ul>
          <button type="button" onClick={() => setNotice([])} className="hover:underline">
            Dismiss
          </button>
        </div>
      )}

      <UploadList
        jobs={jobs}
        onRetry={(id) => void retryUpload(id)}
        onCancel={(id) => void cancelUpload(id)}
        onDismiss={(ids) => void dismissUploads(ids)}
      />

      <div className="flex items-center gap-1.5 px-3 py-2">
        <input
          type="search"
          placeholder="Search files"
          aria-label="Search files"
          value={view.query}
          onChange={(e) => setView({ ...view, query: e.target.value })}
          className="min-w-0 flex-1 rounded-md border border-neutral-300 bg-transparent px-2 py-1 text-xs outline-none focus:border-blue-500 dark:border-neutral-700"
        />
        <select
          aria-label="Filter by type"
          value={view.kind}
          onChange={(e) => setView({ ...view, kind: e.target.value as InboxView['kind'] })}
          className="rounded-md border border-neutral-300 bg-transparent px-1 py-1 text-xs dark:border-neutral-700"
        >
          <option value="all">All types</option>
          {FILE_KINDS.map((k) => (
            <option key={k} value={k}>
              {FILE_KIND_LABELS[k]}
            </option>
          ))}
        </select>
        <select
          aria-label="Sort"
          value={view.sort}
          onChange={(e) => setView({ ...view, sort: e.target.value as InboxView['sort'] })}
          className="rounded-md border border-neutral-300 bg-transparent px-1 py-1 text-xs dark:border-neutral-700"
        >
          <option value="newest">Newest</option>
          <option value="expiring">Expiring soon</option>
        </select>
      </div>

      <main className="min-h-0 flex-1 overflow-y-auto">
        {files === null ? (
          error ? (
            <EmptyState title="Couldn't load your inbox" body={error} action={{ label: 'Try again', onClick: () => void refresh() }} />
          ) : (
            <p className="p-6 text-center text-sm text-neutral-500">Loading…</p>
          )
        ) : files.length === 0 ? (
          <EmptyState title="Your inbox is empty" body="Drop files here, paste with ⌘V / Ctrl+V, or click Upload. Files from your phone show up here too." />
        ) : visible.length === 0 ? (
          <EmptyState title="No matching files" body="Try another search or filter." />
        ) : (
          <ul className="divide-y divide-neutral-100 dark:divide-neutral-800">
            {visible.map((f) => (
              <FileRow key={f.id} file={f} now={now} onPreview={handlePreview} onDownload={handleDownload} onDelete={handleDelete} />
            ))}
          </ul>
        )}
        {files !== null && error && (
          <p role="alert" className="px-3 py-2 text-xs text-red-600 dark:text-red-400">
            {error}
          </p>
        )}
      </main>

      <footer className="border-t border-neutral-200 px-3 py-2 text-xs text-neutral-500 dark:border-neutral-800 dark:text-neutral-400">
        <div className="mb-1 flex justify-between">
          <span>
            {formatBytes(used)} of {formatBytes(LIMITS.maxTotalBytes)} used
          </span>
          <span>
            {files?.length ?? 0} / {LIMITS.maxActiveFiles} files
          </span>
        </div>
        <div
          className="h-1.5 overflow-hidden rounded bg-neutral-200 dark:bg-neutral-800"
          role="meter"
          aria-label="Storage used"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(usedFraction * 100)}
        >
          <div className={`h-full ${usedFraction > 0.9 ? 'bg-red-500' : 'bg-blue-600'}`} style={{ width: `${usedFraction * 100}%` }} />
        </div>
      </footer>

      {dragging && (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center border-2 border-dashed border-blue-500 bg-blue-50/90 text-sm font-medium text-blue-700 dark:bg-blue-950/80 dark:text-blue-200">
          Drop to upload ({EXPIRY_LABELS[expiry].toLowerCase()})
        </div>
      )}

      {preview && <PreviewModal file={preview.file} url={preview.url} onClose={() => setPreview(null)} onDownload={handleDownload} />}
    </div>
  );
}

function EmptyState({ title, body, action }: { title: string; body: string; action?: { label: string; onClick(): void } }) {
  return (
    <div className="flex flex-col items-center gap-1 px-6 py-10 text-center">
      <p className="text-sm font-medium">{title}</p>
      <p className="text-xs text-neutral-500 dark:text-neutral-400">{body}</p>
      {action && (
        <button type="button" onClick={action.onClick} className="mt-2 rounded-md border border-neutral-300 px-3 py-1 text-xs hover:bg-neutral-100 dark:border-neutral-700 dark:hover:bg-neutral-800">
          {action.label}
        </button>
      )}
    </div>
  );
}
