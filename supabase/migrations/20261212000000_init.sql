-- QuickDrop initial schema.
--
-- Access model:
--   * Clients may read their own rows directly (RLS limits them to
--     owner_id = auth.uid()). Clients get NO write access.
--   * Every write goes through the Cloudflare Worker, which connects with the
--     secret (service_role) key, re-checks ownership, and calls the functions
--     below. Those functions are not executable by anon/authenticated.
--   * File bytes live in Cloudflare R2 under r2_key; this database only holds metadata.

-- ---------------------------------------------------------------------------
-- profiles: one row per auth user, created automatically on sign-up.
-- ---------------------------------------------------------------------------
create table public.profiles (
  id         uuid primary key references auth.users (id) on delete cascade,
  plan       text not null default 'free' check (plan in ('free')),
  created_at timestamptz not null default now()
);

alter table public.profiles enable row level security;

create policy "profiles: owner can read"
  on public.profiles for select to authenticated
  using ((select auth.uid()) = id);

create function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id) values (new.id);
  return new;
end;
$$;

revoke execute on function public.handle_new_user() from public, anon, authenticated;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------------------------------------------------------------------------
-- files: metadata for every uploaded file.
-- ---------------------------------------------------------------------------
-- pending: upload URL issued, bytes not confirmed. ready: visible in the inbox.
-- deleted: tombstone. Bytes are gone but the upload URL may still work, so the
-- row is kept (and still counts toward quota) until cleanup removes it.
create type public.file_status as enum ('pending', 'ready', 'deleted');

create table public.files (
  id          uuid primary key,
  -- NOTE: cascading delete removes rows when a user is deleted, but not their
  -- R2 objects. Account deletion must go through the Worker (not built yet).
  owner_id    uuid not null references auth.users (id) on delete cascade,
  r2_key      text not null unique,
  name        text not null check (char_length(name) between 1 and 255),
  mime_type   text not null check (char_length(mime_type) between 3 and 255),
  size_bytes  bigint not null check (size_bytes > 0),
  status      public.file_status not null default 'pending',
  created_at  timestamptz not null default now(),
  expires_at  timestamptz check (expires_at is null or expires_at > created_at),
  uploaded_at timestamptz
);

-- Inbox listing: newest first per owner.
create index files_owner_created_idx on public.files (owner_id, created_at desc, id desc);
-- Cleanup: expired files, and pending uploads that were never finished.
create index files_expires_idx on public.files (expires_at) where expires_at is not null;
create index files_pending_idx on public.files (created_at) where status in ('pending', 'deleted');

alter table public.files enable row level security;

create policy "files: owner can read"
  on public.files for select to authenticated
  using ((select auth.uid()) = owner_id);

-- ---------------------------------------------------------------------------
-- devices: each browser/phone a user signs in on.
-- ---------------------------------------------------------------------------
create table public.devices (
  id           uuid primary key,
  owner_id     uuid not null references auth.users (id) on delete cascade,
  name         text not null check (char_length(name) between 1 and 64),
  platform     text not null check (platform in ('chrome', 'ios', 'android')),
  created_at   timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

create index devices_owner_idx on public.devices (owner_id);

alter table public.devices enable row level security;

create policy "devices: owner can read"
  on public.devices for select to authenticated
  using ((select auth.uid()) = owner_id);

-- ---------------------------------------------------------------------------
-- Worker-only functions.
-- ---------------------------------------------------------------------------

-- Reserves quota and inserts a pending file row atomically. A per-user advisory
-- lock serializes concurrent uploads so two requests can't both pass the quota
-- check. Expired files don't count, even before cleanup has removed them.
-- Raises QUOTA_FILES_EXCEEDED / QUOTA_BYTES_EXCEEDED (SQLSTATE P0001).
create function public.create_pending_file(
  p_owner            uuid,
  p_name             text,
  p_mime_type        text,
  p_size_bytes       bigint,
  p_expires_at       timestamptz,
  p_max_total_bytes  bigint,
  p_max_active_files integer
)
returns public.files
language plpgsql
set search_path = ''
as $$
declare
  v_used_bytes bigint;
  v_used_count integer;
  v_id         uuid := gen_random_uuid();
  v_row        public.files;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_owner::text, 0));

  select coalesce(sum(size_bytes), 0), count(*)
    into v_used_bytes, v_used_count
    from public.files
   where owner_id = p_owner
     and (expires_at is null or expires_at > now());

  if v_used_count >= p_max_active_files then
    raise exception 'QUOTA_FILES_EXCEEDED' using errcode = 'P0001';
  end if;
  if v_used_bytes + p_size_bytes > p_max_total_bytes then
    raise exception 'QUOTA_BYTES_EXCEEDED' using errcode = 'P0001';
  end if;

  insert into public.files (id, owner_id, r2_key, name, mime_type, size_bytes, expires_at)
  values (v_id, p_owner, p_owner::text || '/' || v_id::text, p_name, p_mime_type, p_size_bytes, p_expires_at)
  returning * into v_row;

  return v_row;
end;
$$;

-- One page of a user's inbox: ready, unexpired files, newest first.
-- Keyset pagination: pass the (created_at, id) of the last row from the previous page.
create function public.list_files(
  p_owner          uuid,
  p_limit          integer,
  p_before_created timestamptz default null,
  p_before_id      uuid default null
)
returns setof public.files
language sql
stable
set search_path = ''
as $$
  select *
    from public.files
   where owner_id = p_owner
     and status = 'ready'
     and (expires_at is null or expires_at > now())
     and (p_before_created is null or (created_at, id) < (p_before_created, p_before_id))
   order by created_at desc, id desc
   limit least(greatest(p_limit, 1), 1000);
$$;

-- Rows the cleanup job should remove: expired files, plus pending uploads and
-- tombstones older than the grace period (their upload URLs are dead by then).
create function public.files_due_for_cleanup(p_limit integer, p_pending_grace interval)
returns table (id uuid, r2_key text)
language sql
stable
set search_path = ''
as $$
  select f.id, f.r2_key
    from public.files f
   where f.expires_at <= now()
      or (f.status in ('pending', 'deleted') and f.created_at < now() - p_pending_grace)
   limit p_limit;
$$;

-- Bulk delete for cleanup. Ids go in the request body; a .in() filter would put
-- hundreds of UUIDs in the URL and hit gateway URL-length limits.
create function public.delete_files(p_ids uuid[])
returns void
language sql
set search_path = ''
as $$
  delete from public.files where id = any (p_ids);
$$;

-- Insert-or-touch a device. Returns no row if the id belongs to another user.
-- Raises DEVICE_LIMIT_EXCEEDED when adding a new device past p_max_devices.
create function public.register_device(
  p_owner       uuid,
  p_id          uuid,
  p_name        text,
  p_platform    text,
  p_max_devices integer
)
returns setof public.devices
language plpgsql
set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('devices:' || p_owner::text, 0));

  if not exists (select 1 from public.devices where id = p_id)
     and (select count(*) from public.devices where owner_id = p_owner) >= p_max_devices then
    raise exception 'DEVICE_LIMIT_EXCEEDED' using errcode = 'P0001';
  end if;

  return query
    insert into public.devices as d (id, owner_id, name, platform)
    values (p_id, p_owner, p_name, p_platform)
    on conflict (id) do update
      set name = excluded.name, platform = excluded.platform, last_seen_at = now()
      where d.owner_id = excluded.owner_id
    returning d.*;
end;
$$;

-- Functions are executable by PUBLIC by default; only the Worker (service_role) may call these.
revoke execute on function public.create_pending_file(uuid, text, text, bigint, timestamptz, bigint, integer) from public, anon, authenticated;
revoke execute on function public.list_files(uuid, integer, timestamptz, uuid) from public, anon, authenticated;
revoke execute on function public.files_due_for_cleanup(integer, interval) from public, anon, authenticated;
revoke execute on function public.delete_files(uuid[]) from public, anon, authenticated;
revoke execute on function public.register_device(uuid, uuid, text, text, integer) from public, anon, authenticated;
grant execute on function public.create_pending_file(uuid, text, text, bigint, timestamptz, bigint, integer) to service_role;
grant execute on function public.list_files(uuid, integer, timestamptz, uuid) to service_role;
grant execute on function public.files_due_for_cleanup(integer, interval) to service_role;
grant execute on function public.delete_files(uuid[]) to service_role;
grant execute on function public.register_device(uuid, uuid, text, text, integer) to service_role;

-- Clients may only read (RLS narrows that to their own rows). Supabase grants
-- everything by default, so reset to exactly SELECT for signed-in users.
revoke all on public.profiles, public.files, public.devices from anon, authenticated;
grant select on public.profiles, public.files, public.devices to authenticated;

-- Realtime: deliberately NOT enabled on files yet. Supabase Realtime does not
-- apply RLS to DELETE events, so adding files to the supabase_realtime
-- publication would leak other users' file ids. Sync (Phase 6) will use a
-- private per-user Broadcast channel instead.
