// Inline SVG icons (no icon library dependency).

import type { FileKind } from '../lib/format';

type Props = { className?: string };

export function Logo({ className }: Props) {
  return (
    <svg viewBox="0 0 32 32" className={className} aria-hidden="true">
      <rect width="32" height="32" rx="8" fill="#2563eb" />
      <path d="M16 7v13m0 0-5-5m5 5 5-5M9 24h14" stroke="#fff" strokeWidth="2.6" fill="none" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

const KIND_PATHS: Record<FileKind, string> = {
  image: 'M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15 9.5a1.5 1.5 0 1 0 0-.01',
  video: 'M3 6h13v12H3zM16 10l5-3v10l-5-3',
  audio: 'M9 18V6l10-2v12M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0zM19 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0z',
  pdf: 'M6 3h9l4 4v14H6zM15 3v4h4M9 13h6M9 17h4',
  text: 'M6 3h9l4 4v14H6zM15 3v4h4M9 11h7M9 14h7M9 17h5',
  archive: 'M4 4h16v4H4zM5 8v12h14V8M10 12h4',
  other: 'M6 3h9l4 4v14H6zM15 3v4h4',
};

const KIND_COLORS: Record<FileKind, string> = {
  image: 'text-purple-600 dark:text-purple-400',
  video: 'text-pink-600 dark:text-pink-400',
  audio: 'text-amber-600 dark:text-amber-400',
  pdf: 'text-red-600 dark:text-red-400',
  text: 'text-sky-600 dark:text-sky-400',
  archive: 'text-yellow-700 dark:text-yellow-500',
  other: 'text-neutral-500 dark:text-neutral-400',
};

export function KindIcon({ kind, className }: Props & { kind: FileKind }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={`${KIND_COLORS[kind]} ${className ?? ''}`}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={KIND_PATHS[kind]} />
    </svg>
  );
}

function Stroke({ d, className }: Props & { d: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={className ?? 'h-4 w-4'}
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={d} />
    </svg>
  );
}

export const DownloadIcon = (p: Props) => <Stroke {...p} d="M12 4v11m0 0-4-4m4 4 4-4M5 20h14" />;
export const TrashIcon = (p: Props) => <Stroke {...p} d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" />;
export const EyeIcon = (p: Props) => (
  <Stroke {...p} d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z" />
);
export const UploadIcon = (p: Props) => <Stroke {...p} d="M12 20V9m0 0-4 4m4-4 4 4M5 4h14" />;
export const RefreshIcon = (p: Props) => <Stroke {...p} d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7" />;
export const ExpandIcon = (p: Props) => <Stroke {...p} d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7" />;
export const CloseIcon = (p: Props) => <Stroke {...p} d="M6 6l12 12M18 6 6 18" />;
export const RetryIcon = (p: Props) => <Stroke {...p} d="M4 12a8 8 0 0 1 14-5.3M20 4v5h-5M20 12a8 8 0 0 1-14 5.3M4 20v-5h5" />;
