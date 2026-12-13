// Types shared by the Worker API, the Chrome extension, and the mobile app.
// Wire format is JSON with camelCase keys and ISO-8601 timestamps.

export const EXPIRY_OPTIONS = ['15m', '1h', '24h', '7d', '30d', 'never'] as const;
export type ExpiryOption = (typeof EXPIRY_OPTIONS)[number];

/** Lifetime of each expiry option in milliseconds; `null` means kept until deleted by hand. */
export const EXPIRY_DURATION_MS: Record<ExpiryOption, number | null> = {
  '15m': 15 * 60 * 1000,
  '1h': 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
  never: null,
};

/** `pending`: upload link issued, bytes not confirmed yet. `ready`: in R2 and visible in the inbox. */
export type FileStatus = 'pending' | 'ready';

export interface FileRecord {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  status: FileStatus;
  createdAt: string;
  /** `null` when the file never expires (manual deletion only). */
  expiresAt: string | null;
  uploadedAt: string | null;
}

// ---- Requests / responses ----

export interface CreateUploadRequest {
  name: string;
  mimeType: string;
  sizeBytes: number;
  expiry: ExpiryOption;
}

export interface CreateUploadResponse {
  file: FileRecord;
  /** Presigned R2 URL. Send the bytes with `PUT` and exactly the headers in `uploadHeaders`. */
  uploadUrl: string;
  uploadHeaders: Record<string, string>;
  uploadUrlExpiresAt: string;
}

export interface CompleteUploadResponse {
  file: FileRecord;
}

export interface ListFilesResponse {
  files: FileRecord[];
  /** Pass as `?cursor=` to get the next page; `null` when there are no more files. */
  nextCursor: string | null;
}

export type UrlDisposition = 'inline' | 'attachment';

export interface FileUrlResponse {
  url: string;
  expiresAt: string;
  /** The disposition actually used; risky types are always served as `attachment`. */
  disposition: UrlDisposition;
}

export const DEVICE_PLATFORMS = ['chrome', 'ios', 'android'] as const;
export type DevicePlatform = (typeof DEVICE_PLATFORMS)[number];

export interface RegisterDeviceRequest {
  /** Client-generated UUID, stored locally so the same device re-registers idempotently. */
  id: string;
  name: string;
  platform: DevicePlatform;
}

export interface DeviceRecord {
  id: string;
  name: string;
  platform: DevicePlatform;
  createdAt: string;
  lastSeenAt: string;
}

// ---- Errors ----

export const ERROR_CODES = [
  'UNAUTHORIZED',
  'INVALID_REQUEST',
  'FILE_TOO_LARGE',
  'QUOTA_BYTES_EXCEEDED',
  'QUOTA_FILES_EXCEEDED',
  'NOT_FOUND',
  'FILE_EXPIRED',
  'UPLOAD_INCOMPLETE',
  'SIZE_MISMATCH',
  'RATE_LIMITED',
  'INTERNAL',
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export interface ApiErrorBody {
  error: { code: ErrorCode; message: string };
}
