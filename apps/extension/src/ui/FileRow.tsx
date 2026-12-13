import type { FileRecord, FileUrlResponse, UrlDisposition } from '@quickdrop/shared';
import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { fileKind, formatAgo, formatBytes, formatCountdown } from '../lib/format';
import { DownloadIcon, EyeIcon, KindIcon, TrashIcon } from './icons';

// Signed URLs are reused until shortly before they expire (they last up to 5 minutes).
const urlCache = new Map<string, FileUrlResponse>();
export async function getUrl(id: string, disposition: UrlDisposition): Promise<FileUrlResponse> {
  const key = `${id}:${disposition}`;
  const cached = urlCache.get(key);
  if (cached && Date.parse(cached.expiresAt) - Date.now() > 30_000) return cached;
  const fresh = await api.getFileUrl(id, disposition);
  urlCache.set(key, fresh);
  return fresh;
}

/** Thumbnails are only loaded for images up to this size, and only once the row is visible. */
const MAX_THUMB_BYTES = 8 * 1024 * 1024;

function Thumb({ file }: { file: FileRecord }) {
  const kind = fileKind(file.mimeType);
  const ref = useRef<HTMLDivElement>(null);
  const [src, setSrc] = useState<string | null>(null);
  const wantsThumb = kind === 'image' && file.sizeBytes <= MAX_THUMB_BYTES && file.mimeType !== 'image/svg+xml';

  useEffect(() => {
    if (!wantsThumb || !ref.current) return;
    let cancelled = false;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      observer.disconnect();
      getUrl(file.id, 'inline')
        .then((res) => {
          if (!cancelled && res.disposition === 'inline') setSrc(res.url);
        })
        .catch(() => undefined); // the kind icon stays as a fallback
    });
    observer.observe(ref.current);
    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [file.id, wantsThumb]);

  return (
    <div ref={ref} className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-md bg-neutral-100 dark:bg-neutral-800">
      {src ? (
        <img src={src} alt="" className="h-full w-full object-cover" onError={() => setSrc(null)} />
      ) : (
        <KindIcon kind={kind} className="h-5 w-5" />
      )}
    </div>
  );
}

interface Props {
  file: FileRecord;
  now: number;
  onPreview(file: FileRecord): void;
  onDownload(file: FileRecord): void;
  onDelete(file: FileRecord): Promise<void>;
}

export function FileRow({ file, now, onPreview, onDownload, onDelete }: Props) {
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const countdown = formatCountdown(file.expiresAt, now);
  const soon = file.expiresAt !== null && Date.parse(file.expiresAt) - now < 5 * 60 * 1000;

  return (
    <li className="group flex items-center gap-3 px-3 py-2 hover:bg-neutral-50 dark:hover:bg-neutral-800/60">
      <button type="button" onClick={() => onPreview(file)} className="shrink-0" title="Preview">
        <Thumb file={file} />
      </button>
      <div className="min-w-0 flex-1">
        <button
          type="button"
          onClick={() => onPreview(file)}
          className="block w-full truncate text-left text-sm font-medium hover:underline"
          title={file.name}
        >
          {file.name}
        </button>
        <p className="truncate text-xs text-neutral-500 dark:text-neutral-400">
          {formatBytes(file.sizeBytes)} · {formatAgo(file.uploadedAt ?? file.createdAt, now)} ·{' '}
          <span className={soon ? 'text-amber-600 dark:text-amber-400' : undefined}>{countdown}</span>
        </p>
      </div>
      {confirming ? (
        <div className="flex shrink-0 items-center gap-1 text-xs">
          <span className="text-neutral-600 dark:text-neutral-300">Delete?</span>
          <button
            type="button"
            disabled={deleting}
            onClick={async () => {
              setDeleting(true);
              try {
                await onDelete(file);
              } finally {
                setDeleting(false);
                setConfirming(false);
              }
            }}
            className="rounded bg-red-600 px-2 py-1 font-medium text-white hover:bg-red-700 disabled:opacity-60"
          >
            {deleting ? '…' : 'Yes'}
          </button>
          <button
            type="button"
            onClick={() => setConfirming(false)}
            className="rounded px-2 py-1 hover:bg-neutral-200 dark:hover:bg-neutral-700"
          >
            No
          </button>
        </div>
      ) : (
        <div className="flex shrink-0 items-center gap-0.5 text-neutral-500 opacity-70 group-hover:opacity-100 dark:text-neutral-400">
          <IconButton label={`Preview ${file.name}`} onClick={() => onPreview(file)}>
            <EyeIcon />
          </IconButton>
          <IconButton label={`Download ${file.name}`} onClick={() => onDownload(file)}>
            <DownloadIcon />
          </IconButton>
          <IconButton label={`Delete ${file.name}`} onClick={() => setConfirming(true)}>
            <TrashIcon />
          </IconButton>
        </div>
      )}
    </li>
  );
}

function IconButton({ label, onClick, children }: { label: string; onClick(): void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label.split(' ')[0]}
      onClick={onClick}
      className="rounded p-1.5 hover:bg-neutral-200 hover:text-neutral-900 dark:hover:bg-neutral-700 dark:hover:text-neutral-100"
    >
      {children}
    </button>
  );
}
