// Turns any error into a short message for the UI.

import { ApiClientError } from '@quickdrop/api';
import { LIMITS } from '@quickdrop/validation';
import { formatBytes } from './format';

export function userMessage(err: unknown): string {
  if (err instanceof ApiClientError) {
    switch (err.code) {
      case 'NETWORK':
        return navigator.onLine ? "Can't reach QuickDrop. Check your connection and try again." : "You're offline.";
      case 'UNAUTHORIZED':
        return 'Your session expired. Please sign in again.';
      case 'FILE_TOO_LARGE':
        return `That file is too large. The limit is ${formatBytes(LIMITS.maxFileSizeBytes)} per file.`;
      case 'QUOTA_BYTES_EXCEEDED':
        return `Your storage is full (${formatBytes(LIMITS.maxTotalBytes)}). Delete some files first.`;
      case 'QUOTA_FILES_EXCEEDED':
        return `You can keep up to ${LIMITS.maxActiveFiles} files. Delete some first.`;
      case 'NOT_FOUND':
        return 'That file no longer exists.';
      case 'FILE_EXPIRED':
        return 'That file has expired.';
      case 'RATE_LIMITED':
        return 'Too many requests. Wait a minute and try again.';
      case 'SIZE_MISMATCH':
      case 'UPLOAD_INCOMPLETE':
        return 'The upload did not finish. Please try again.';
      case 'INVALID_REQUEST':
        return err.message;
      default:
        return 'Something went wrong. Please try again.';
    }
  }
  if (err instanceof Error && err.message) return err.message;
  return 'Something went wrong. Please try again.';
}
