import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { DevicePlatform } from '@quickdrop/shared';
import { LIMITS } from '@quickdrop/validation';
import { ApiError } from './errors.ts';
import type { FileRepo, FileRow } from './ports.ts';

// Reuse one client per isolate; it's just a configured fetch wrapper.
const clients = new Map<string, SupabaseClient>();

function client(url: string, secretKey: string): SupabaseClient {
  const cacheKey = `${url}\n${secretKey}`;
  let c = clients.get(cacheKey);
  if (!c) {
    c = createClient(url, secretKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
    clients.set(cacheKey, c);
  }
  return c;
}

function dbError(op: string, error: { message: string }): never {
  throw new Error(`db.${op}: ${error.message}`);
}

interface DeviceRow {
  id: string;
  name: string;
  platform: DevicePlatform;
  created_at: string;
  last_seen_at: string;
}

/**
 * Talks to Postgres through Supabase's REST API with the secret key, which
 * bypasses RLS. Every query that touches user data filters on owner_id
 * explicitly; that filter is the access check.
 */
export function supabaseFileRepo(url: string, secretKey: string): FileRepo {
  const db = client(url, secretKey);

  return {
    async createPending(i) {
      const { data, error } = await db
        .rpc('create_pending_file', {
          p_owner: i.ownerId,
          p_name: i.name,
          p_mime_type: i.mimeType,
          p_size_bytes: i.sizeBytes,
          p_expires_at: i.expiresAt?.toISOString() ?? null,
          p_max_total_bytes: i.maxTotalBytes,
          p_max_active_files: i.maxActiveFiles,
        })
        .single<FileRow>();
      if (error) {
        if (error.message === 'QUOTA_FILES_EXCEEDED') {
          throw new ApiError('QUOTA_FILES_EXCEEDED', 'You have reached the maximum number of files');
        }
        if (error.message === 'QUOTA_BYTES_EXCEEDED') {
          throw new ApiError('QUOTA_BYTES_EXCEEDED', 'Not enough storage left for this file');
        }
        dbError('createPending', error);
      }
      return data;
    },

    async getOwned(ownerId, id) {
      const { data, error } = await db
        .from('files')
        .select('*')
        .eq('id', id)
        .eq('owner_id', ownerId)
        .maybeSingle<FileRow>();
      if (error) dbError('getOwned', error);
      return data;
    },

    async markReady(ownerId, id) {
      const { data, error } = await db
        .from('files')
        .update({ status: 'ready', uploaded_at: new Date().toISOString() })
        .eq('id', id)
        .eq('owner_id', ownerId)
        .eq('status', 'pending')
        .select('*')
        .maybeSingle<FileRow>();
      if (error) dbError('markReady', error);
      return data;
    },

    async listReady(ownerId, limit, before) {
      const { data, error } = await db.rpc('list_files', {
        p_owner: ownerId,
        p_limit: limit,
        p_before_created: before?.createdAt ?? null,
        p_before_id: before?.id ?? null,
      });
      if (error) dbError('listReady', error);
      return (data ?? []) as FileRow[];
    },

    async deleteOwned(ownerId, id) {
      const { error } = await db.from('files').delete().eq('id', id).eq('owner_id', ownerId);
      if (error) dbError('deleteOwned', error);
    },

    async tombstone(ownerId, id) {
      const { error } = await db.from('files').update({ status: 'deleted' }).eq('id', id).eq('owner_id', ownerId);
      if (error) dbError('tombstone', error);
    },

    async dueForCleanup(limit, pendingGraceSeconds) {
      const { data, error } = await db.rpc('files_due_for_cleanup', {
        p_limit: limit,
        p_pending_grace: `${pendingGraceSeconds} seconds`,
      });
      if (error) dbError('dueForCleanup', error);
      return (data ?? []) as Array<{ id: string; r2_key: string }>;
    },

    async deleteByIds(ids) {
      if (ids.length === 0) return;
      // RPC so the ids travel in the POST body, not a ~20 KB URL.
      const { error } = await db.rpc('delete_files', { p_ids: ids });
      if (error) dbError('deleteByIds', error);
    },

    async registerDevice(ownerId, d) {
      const { data, error } = await db.rpc('register_device', {
        p_owner: ownerId,
        p_id: d.id,
        p_name: d.name,
        p_platform: d.platform,
        p_max_devices: LIMITS.maxDevicesPerUser,
      });
      if (error) {
        if (error.message === 'DEVICE_LIMIT_EXCEEDED') {
          throw new ApiError('INVALID_REQUEST', `You can register at most ${LIMITS.maxDevicesPerUser} devices`);
        }
        dbError('registerDevice', error);
      }
      const row = (data as DeviceRow[] | null)?.[0];
      if (!row) return null;
      return {
        id: row.id,
        name: row.name,
        platform: row.platform,
        createdAt: row.created_at,
        lastSeenAt: row.last_seen_at,
      };
    },
  };
}
