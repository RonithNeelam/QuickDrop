import type { FileRecord } from '@quickdrop/shared';
import { useEffect, useRef } from 'react';
import { CloseIcon, DownloadIcon } from './icons';

interface Props {
  file: FileRecord;
  url: string;
  onClose(): void;
  onDownload(file: FileRecord): void;
}

/** Full-size image preview inside the popup/page. Other types open in a browser tab. */
export function PreviewModal({ file, url, onClose, onDownload }: Props) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // Mount only: the parent re-renders every second (countdowns), which must not move focus.
  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <div role="dialog" aria-modal="true" aria-label={`Preview of ${file.name}`} className="fixed inset-0 z-20 flex flex-col bg-black/90 text-white">
      <div className="flex items-center gap-2 p-2">
        <span className="min-w-0 flex-1 truncate text-sm" title={file.name}>
          {file.name}
        </span>
        <button type="button" aria-label="Download" title="Download" onClick={() => onDownload(file)} className="rounded p-1.5 hover:bg-white/15">
          <DownloadIcon />
        </button>
        <button ref={closeRef} type="button" aria-label="Close preview" title="Close" onClick={onClose} className="rounded p-1.5 hover:bg-white/15">
          <CloseIcon />
        </button>
      </div>
      <button type="button" className="flex min-h-0 flex-1 items-center justify-center p-2" onClick={onClose} aria-label="Close preview">
        <img src={url} alt={file.name} className="max-h-full max-w-full object-contain" />
      </button>
    </div>
  );
}
