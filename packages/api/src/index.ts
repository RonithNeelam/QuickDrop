// Typed client for the QuickDrop Worker API. Used by the Chrome extension and
// (later) the mobile app, so both talk to the API the same way.
//
// It only does HTTP + JSON. Getting a login token is the caller's job
// (`getAccessToken`), so the client works with any auth storage.

import {
  ERROR_CODES,
  type ApiErrorBody,
  type CompleteUploadResponse,
  type CreateUploadRequest,
  type CreateUploadResponse,
  type DeviceRecord,
  type ErrorCode,
  type FileRecord,
  type FileUrlResponse,
  type ListFilesResponse,
  type RegisterDeviceRequest,
  type UrlDisposition,
} from '@quickdrop/shared';

/** API error codes plus `NETWORK`: the request never got an HTTP response (offline, DNS, CORS). */
export type ClientErrorCode = ErrorCode | 'NETWORK';

export class ApiClientError extends Error {
  readonly code: ClientErrorCode;
  /** HTTP status, or 0 when there was no response. */
  readonly status: number;

  constructor(code: ClientErrorCode, message: string, status: number) {
    super(message);
    this.name = 'ApiClientError';
    this.code = code;
    this.status = status;
  }
}

export interface ApiClientOptions {
  /** e.g. `https://quickdrop-api.example.workers.dev` (no trailing slash needed). */
  baseUrl: string;
  /** Returns a valid Supabase access token, or `null` when signed out. */
  getAccessToken: () => Promise<string | null>;
  /** Injected for tests; defaults to the global `fetch`. */
  fetch?: typeof fetch;
}

/** The API never returns more than this per page, and a user never has more active files. */
export const MAX_PAGE_SIZE = 100;

export function createApiClient(options: ApiClientOptions) {
  const base = options.baseUrl.replace(/\/+$/, '');
  const doFetch = options.fetch ?? ((input, init) => fetch(input, init));

  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const token = await options.getAccessToken();
    if (!token) throw new ApiClientError('UNAUTHORIZED', 'Not signed in', 401);

    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (body !== undefined) headers['content-type'] = 'application/json';

    let res: Response;
    try {
      res = await doFetch(base + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      throw new ApiClientError('NETWORK', err instanceof Error ? err.message : 'Network error', 0);
    }

    if (res.status === 204) return undefined as T;

    const text = await res.text();
    let json: unknown = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }

    if (!res.ok) throw toClientError(res.status, json);
    if (json === null) throw new ApiClientError('INTERNAL', 'Empty or invalid response', res.status);
    return json as T;
  }

  return {
    /** One page of the inbox, newest first. */
    listFiles(params: { limit?: number; cursor?: string | null } = {}): Promise<ListFilesResponse> {
      const q = new URLSearchParams();
      if (params.limit !== undefined) q.set('limit', String(params.limit));
      if (params.cursor) q.set('cursor', params.cursor);
      const qs = q.toString();
      return request('GET', `/v1/files${qs ? `?${qs}` : ''}`);
    },

    /** The whole inbox. Bounded: a user can't have more than `maxActiveFiles` ready files. */
    async listAllFiles(): Promise<FileRecord[]> {
      const files: FileRecord[] = [];
      let cursor: string | null = null;
      // Hard stop as a guard against a server bug returning the same cursor forever.
      for (let page = 0; page < 50; page++) {
        const res: ListFilesResponse = await this.listFiles({ limit: MAX_PAGE_SIZE, cursor });
        files.push(...res.files);
        if (!res.nextCursor) return files;
        cursor = res.nextCursor;
      }
      return files;
    },

    createUpload(req: CreateUploadRequest): Promise<CreateUploadResponse> {
      return request('POST', '/v1/files', req);
    },

    completeUpload(id: string): Promise<CompleteUploadResponse> {
      return request('POST', `/v1/files/${encodeURIComponent(id)}/complete`);
    },

    getFileUrl(id: string, disposition: UrlDisposition): Promise<FileUrlResponse> {
      return request('GET', `/v1/files/${encodeURIComponent(id)}/url?disposition=${disposition}`);
    },

    deleteFile(id: string): Promise<void> {
      return request('DELETE', `/v1/files/${encodeURIComponent(id)}`);
    },

    registerDevice(req: RegisterDeviceRequest): Promise<DeviceRecord> {
      return request('POST', '/v1/devices', req);
    },
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;

function toClientError(status: number, json: unknown): ApiClientError {
  const err = (json as Partial<ApiErrorBody> | null)?.error;
  const code = err && (ERROR_CODES as readonly string[]).includes(err.code) ? err.code : fallbackCode(status);
  const message = typeof err?.message === 'string' ? err.message : `Request failed (${status})`;
  return new ApiClientError(code, message, status);
}

function fallbackCode(status: number): ErrorCode {
  if (status === 401) return 'UNAUTHORIZED';
  if (status === 404) return 'NOT_FOUND';
  if (status === 429) return 'RATE_LIMITED';
  if (status >= 400 && status < 500) return 'INVALID_REQUEST';
  return 'INTERNAL';
}
