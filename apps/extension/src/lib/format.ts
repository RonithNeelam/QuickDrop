// Pure formatting helpers for the inbox UI (unit tested).

import type { FileRecord } from '@quickdrop/shared';

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/** "Expires in 4m 05s" style countdown. `null` expiry means kept until deleted. */
export function formatCountdown(expiresAt: string | null, nowMs: number): string {
  if (expiresAt === null) return 'Never expires';
  const ms = Date.parse(expiresAt) - nowMs;
  if (!Number.isFinite(ms)) return '';
  if (ms <= 0) return 'Expired';
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (d > 0) return `Expires in ${d}d ${h}h`;
  if (h > 0) return `Expires in ${h}h ${m}m`;
  if (m > 0) return `Expires in ${m}m ${String(sec).padStart(2, '0')}s`;
  return `Expires in ${sec}s`;
}

/** "just now", "5m ago", "3h ago", "2d ago", or a date for older items. */
export function formatAgo(iso: string | null, nowMs: number): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.floor((nowMs - t) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d ago`;
  return new Date(t).toLocaleDateString();
}

export const FILE_KINDS = ['image', 'video', 'audio', 'pdf', 'text', 'archive', 'other'] as const;
export type FileKind = (typeof FILE_KINDS)[number];

export const FILE_KIND_LABELS: Record<FileKind, string> = {
  image: 'Images',
  video: 'Videos',
  audio: 'Audio',
  pdf: 'PDFs',
  text: 'Text',
  archive: 'Archives',
  other: 'Other',
};

const ARCHIVE_TYPES = new Set([
  'application/zip',
  'application/x-zip-compressed',
  'application/x-7z-compressed',
  'application/x-rar-compressed',
  'application/vnd.rar',
  'application/x-tar',
  'application/gzip',
  'application/x-gzip',
  'application/x-bzip2',
]);

const TEXT_TYPES = new Set(['application/json', 'application/xml', 'application/x-yaml', 'application/yaml']);

export function fileKind(mimeType: string): FileKind {
  const mime = mimeType.toLowerCase();
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime === 'application/pdf') return 'pdf';
  if (mime.startsWith('text/') || TEXT_TYPES.has(mime)) return 'text';
  if (ARCHIVE_TYPES.has(mime)) return 'archive';
  return 'other';
}

export type SortOrder = 'newest' | 'expiring';

export interface InboxView {
  query: string;
  kind: FileKind | 'all';
  sort: SortOrder;
}

/** Search by name, filter by kind, then sort. Never mutates the input. */
export function applyView(files: readonly FileRecord[], view: InboxView, nowMs: number): FileRecord[] {
  const q = view.query.trim().toLowerCase();
  const visible = files.filter(
    (f) =>
      (f.expiresAt === null || Date.parse(f.expiresAt) > nowMs) &&
      (q === '' || f.name.toLowerCase().includes(q)) &&
      (view.kind === 'all' || fileKind(f.mimeType) === view.kind),
  );
  const created = (f: FileRecord) => Date.parse(f.createdAt);
  if (view.sort === 'newest') {
    return visible.sort((a, b) => created(b) - created(a) || b.id.localeCompare(a.id));
  }
  // Expiring soonest first; files that never expire go last, newest first among them.
  const expiry = (f: FileRecord) => (f.expiresAt === null ? Number.POSITIVE_INFINITY : Date.parse(f.expiresAt));
  return visible.sort((a, b) => {
    const diff = expiry(a) - expiry(b);
    if (diff !== 0 && Number.isFinite(diff)) return diff;
    if (expiry(a) !== expiry(b)) return expiry(a) === Number.POSITIVE_INFINITY ? 1 : -1;
    return created(b) - created(a);
  });
}

/** Storage used by the files in the inbox. */
export function totalBytes(files: readonly FileRecord[]): number {
  return files.reduce((sum, f) => sum + f.sizeBytes, 0);
}
