// The Worker's three outside dependencies, behind small interfaces so route
// logic can be unit-tested with in-memory fakes. Production implementations
// live in auth.ts, db.ts and storage.ts.

import type { DeviceRecord, FileStatus, RegisterDeviceRequest } from '@quickdrop/shared';

export interface AuthUser {
  id: string;
}

export interface TokenVerifier {
  /** Returns the user for a valid Supabase access token, or throws ApiError('UNAUTHORIZED'). */
  verify(token: string): Promise<AuthUser>;
}

/**
 * A files row as stored. Timestamps are kept as the exact strings Postgres returned (µs precision).
 * `deleted` is an internal tombstone (never shown to clients): the bytes are gone but the row is
 * kept, still counting toward quota, until its upload URL can no longer be used.
 */
export interface FileRow {
  id: string;
  owner_id: string;
  r2_key: string;
  name: string;
  mime_type: string;
  size_bytes: number;
  status: FileStatus | 'deleted';
  created_at: string;
  expires_at: string | null;
  uploaded_at: string | null;
}

export interface ListCursor {
  createdAt: string;
  id: string;
}

export interface FileRepo {
  /** Throws ApiError('QUOTA_*') if the user is over quota. */
  createPending(input: {
    ownerId: string;
    name: string;
    mimeType: string;
    sizeBytes: number;
    expiresAt: Date | null;
    maxTotalBytes: number;
    maxActiveFiles: number;
  }): Promise<FileRow>;
  getOwned(ownerId: string, id: string): Promise<FileRow | null>;
  /** pending → ready. Returns null if the row is gone or no longer pending. */
  markReady(ownerId: string, id: string): Promise<FileRow | null>;
  listReady(ownerId: string, limit: number, before: ListCursor | null): Promise<FileRow[]>;
  deleteOwned(ownerId: string, id: string): Promise<void>;
  /** Marks the row `deleted` (see FileRow). */
  tombstone(ownerId: string, id: string): Promise<void>;
  /** Cleanup: expired rows, plus pending/deleted rows older than `pendingGraceSeconds`. */
  dueForCleanup(limit: number, pendingGraceSeconds: number): Promise<Array<{ id: string; r2_key: string }>>;
  deleteByIds(ids: string[]): Promise<void>;
  /**
   * Returns null if the device id is already registered to another user.
   * Throws ApiError('INVALID_REQUEST') if the user is at the device limit.
   */
  registerDevice(ownerId: string, device: RegisterDeviceRequest): Promise<DeviceRecord | null>;
}

export interface ObjectStore {
  presignPut(
    key: string,
    contentType: string,
    sizeBytes: number,
    ttlSeconds: number,
  ): Promise<{ url: string; headers: Record<string, string> }>;
  presignGet(
    key: string,
    opts: { contentType: string; contentDisposition: string; ttlSeconds: number },
  ): Promise<string>;
  /** Size in bytes, or null if the object doesn't exist. */
  head(key: string): Promise<{ size: number } | null>;
  /** Deletes up to 1000 keys. Missing keys are not an error. */
  delete(keys: string[]): Promise<void>;
}

export interface Services {
  auth: TokenVerifier;
  files: FileRepo;
  store: ObjectStore;
  now: () => Date;
}
