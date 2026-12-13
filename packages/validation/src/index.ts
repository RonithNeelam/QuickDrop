// Validation rules shared by the Worker (authoritative) and the clients (fast feedback).
// The Worker always re-validates: never trust a client-side check alone.

import {
  DEVICE_PLATFORMS,
  EXPIRY_DURATION_MS,
  EXPIRY_OPTIONS,
  type CreateUploadRequest,
  type DevicePlatform,
  type ErrorCode,
  type ExpiryOption,
  type RegisterDeviceRequest,
} from '@quickdrop/shared';

/** Free-tier limits. Conservative until real storage costs are measured. */
export const LIMITS = {
  maxFileSizeBytes: 100 * 1024 * 1024, // 100 MB
  maxTotalBytes: 1024 * 1024 * 1024, // 1 GB across all live files
  maxActiveFiles: 100,
  maxFileNameLength: 255,
  maxDeviceNameLength: 64,
  maxDevicesPerUser: 10,
} as const;

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: ErrorCode; message: string };

const fail = (code: ErrorCode, message: string) => ({ ok: false, code, message }) as const;

// RFC 6838 restricted-name characters, lowercase only after normalization.
const MIME_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/;
// Control chars and path separators are never allowed in a stored name.
const UNSAFE_NAME_CHARS = /[\u0000-\u001f\u007f/\\]/g;
// Invisible and bidi-override characters can disguise a name
// ("invoice\u202Efdp.exe" displays as "invoiceexe.pdf"); they are dropped.
const INVISIBLE_CHARS = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
// Reject absurd input before doing per-character work on it.
const MAX_RAW_NAME_LENGTH = 4 * LIMITS.maxFileNameLength;

export function isExpiryOption(value: unknown): value is ExpiryOption {
  return typeof value === 'string' && (EXPIRY_OPTIONS as readonly string[]).includes(value);
}

/** Absolute expiry time for an option, or `null` for `never`. */
export function computeExpiresAt(expiry: ExpiryOption, now: Date): Date | null {
  const ms = EXPIRY_DURATION_MS[expiry];
  return ms === null ? null : new Date(now.getTime() + ms);
}

/**
 * Makes a user-supplied file name safe to store and show: NFC-normalized, no
 * control characters or path separators, trimmed, and at most
 * `LIMITS.maxFileNameLength` characters with the extension kept when truncating.
 * Returns `null` if nothing usable is left.
 */
export function sanitizeFileName(raw: string): string | null {
  let name = raw.normalize('NFC').replace(INVISIBLE_CHARS, '').replace(UNSAFE_NAME_CHARS, '_').trim();
  // Leading dots would make hidden files on download; "." and ".." are meaningless.
  name = name.replace(/^\.+/, '').trim();
  if (name.length === 0) return null;

  const chars = Array.from(name); // count code points, not UTF-16 units
  if (chars.length <= LIMITS.maxFileNameLength) return name;

  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? Array.from(name.slice(dot)) : [];
  if (ext.length > 0 && ext.length <= 16) {
    const base = Array.from(name.slice(0, dot)).slice(0, LIMITS.maxFileNameLength - ext.length);
    return base.join('') + ext.join('');
  }
  return chars.slice(0, LIMITS.maxFileNameLength).join('');
}

/** Lowercases and strips parameters (`; charset=...`). Empty or malformed → `application/octet-stream`. */
export function normalizeMimeType(raw: string): string {
  const base = raw.split(';', 1)[0]!.trim().toLowerCase();
  return MIME_RE.test(base) ? base : 'application/octet-stream';
}

// Types a browser can render safely from a signed URL. Anything that can run
// script (HTML, SVG, XML, JS) is excluded and always served as a download.
const INLINE_PREFIXES = ['image/', 'video/', 'audio/'];
const INLINE_EXACT = new Set(['application/pdf', 'text/plain', 'text/csv', 'text/markdown', 'application/json']);
const NEVER_INLINE = new Set(['image/svg+xml']);

export function isInlinePreviewable(mimeType: string): boolean {
  if (NEVER_INLINE.has(mimeType)) return false;
  return INLINE_EXACT.has(mimeType) || INLINE_PREFIXES.some((p) => mimeType.startsWith(p));
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function validateCreateUpload(input: unknown): ValidationResult<CreateUploadRequest> {
  if (!isPlainObject(input)) return fail('INVALID_REQUEST', 'Body must be a JSON object');
  const { name, mimeType, sizeBytes, expiry } = input;

  if (typeof name !== 'string') return fail('INVALID_REQUEST', 'name must be a string');
  if (name.length > MAX_RAW_NAME_LENGTH) return fail('INVALID_REQUEST', 'name is too long');
  const safeName = sanitizeFileName(name);
  if (safeName === null) return fail('INVALID_REQUEST', 'name is empty');

  if (mimeType !== undefined && typeof mimeType !== 'string') {
    return fail('INVALID_REQUEST', 'mimeType must be a string');
  }

  if (typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
    return fail('INVALID_REQUEST', 'sizeBytes must be a positive integer');
  }
  if (sizeBytes > LIMITS.maxFileSizeBytes) {
    return fail('FILE_TOO_LARGE', `Files can be at most ${LIMITS.maxFileSizeBytes} bytes`);
  }

  if (!isExpiryOption(expiry)) {
    return fail('INVALID_REQUEST', `expiry must be one of ${EXPIRY_OPTIONS.join(', ')}`);
  }

  return {
    ok: true,
    value: { name: safeName, mimeType: normalizeMimeType(mimeType ?? ''), sizeBytes, expiry },
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function validateRegisterDevice(input: unknown): ValidationResult<RegisterDeviceRequest> {
  if (!isPlainObject(input)) return fail('INVALID_REQUEST', 'Body must be a JSON object');
  const { id, name, platform } = input;

  if (!isUuid(id)) return fail('INVALID_REQUEST', 'id must be a UUID');
  if (typeof name !== 'string' || name.length > MAX_RAW_NAME_LENGTH) {
    return fail('INVALID_REQUEST', 'name must be a short string');
  }
  const safeName = name.normalize('NFC').replace(INVISIBLE_CHARS, '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (safeName.length === 0 || Array.from(safeName).length > LIMITS.maxDeviceNameLength) {
    return fail('INVALID_REQUEST', `name must be 1-${LIMITS.maxDeviceNameLength} characters`);
  }
  if (typeof platform !== 'string' || !(DEVICE_PLATFORMS as readonly string[]).includes(platform)) {
    return fail('INVALID_REQUEST', `platform must be one of ${DEVICE_PLATFORMS.join(', ')}`);
  }

  return { ok: true, value: { id: id.toLowerCase(), name: safeName, platform: platform as DevicePlatform } };
}
