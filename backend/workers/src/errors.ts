import type { ApiErrorBody, ErrorCode } from '@quickdrop/shared';

const STATUS: Record<ErrorCode, 400 | 401 | 404 | 409 | 410 | 413 | 429 | 500> = {
  UNAUTHORIZED: 401,
  INVALID_REQUEST: 400,
  FILE_TOO_LARGE: 413,
  QUOTA_BYTES_EXCEEDED: 409,
  QUOTA_FILES_EXCEEDED: 409,
  NOT_FOUND: 404,
  FILE_EXPIRED: 410,
  UPLOAD_INCOMPLETE: 409,
  SIZE_MISMATCH: 400,
  RATE_LIMITED: 429,
  INTERNAL: 500,
};

/** An error that is safe to show the client. Anything else becomes a generic 500. */
export class ApiError extends Error {
  readonly status: number;
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.status = STATUS[code];
  }

  toBody(): ApiErrorBody {
    return { error: { code: this.code, message: this.message } };
  }
}
