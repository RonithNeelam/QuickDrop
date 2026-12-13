// Runs the real Supabase migration against an in-process Postgres (PGlite) with a
// minimal stand-in for the Supabase-provided pieces (auth schema, roles, grants).
// This checks the SQL itself: constraints, quota logic, pagination, cleanup
// selection, RLS, and that clients can't call Worker-only functions.

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const MIGRATION = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), '../../../supabase/migrations/20261212000000_init.sql'),
  'utf8',
);

// What a Supabase project already has before our migration runs.
const SUPABASE_STUB = `
  create role anon nologin;
  create role authenticated nologin;
  create role service_role nologin bypassrls;
  create schema auth;
  create table auth.users (id uuid primary key, email text);
  create function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  grant usage on schema auth to anon, authenticated, service_role;
  grant execute on function auth.uid() to anon, authenticated, service_role;
  grant usage on schema public to anon, authenticated, service_role;
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
  create publication supabase_realtime;
`;

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

let db: PGlite;

async function asUser(uid: string, fn: () => Promise<void>) {
  await db.exec(`set role authenticated; select set_config('request.jwt.claim.sub', '${uid}', false);`);
  try {
    await fn();
  } finally {
    await db.exec(`reset role; select set_config('request.jwt.claim.sub', '', false);`);
  }
}

async function createPending(owner: string, size = 10, expiresSql = "now() + interval '1 hour'", maxBytes = 1000, maxFiles = 5) {
  const r = await db.query<{ id: string; r2_key: string; status: string }>(
    `select * from public.create_pending_file($1, 'f.txt', 'text/plain', $2, ${expiresSql}, $3, $4)`,
    [owner, size, maxBytes, maxFiles],
  );
  return r.rows[0]!;
}

beforeAll(async () => {
  db = new PGlite();
  await db.exec(SUPABASE_STUB);
  await db.exec(MIGRATION);
  await db.exec(`insert into auth.users (id) values ('${A}'), ('${B}')`);
});

afterAll(async () => db.close());

beforeEach(async () => {
  await db.exec('delete from public.files; delete from public.devices;');
});

describe('schema', () => {
  it('creates a profile when a user signs up', async () => {
    const r = await db.query<{ id: string; plan: string }>('select id, plan from public.profiles order by id');
    expect(r.rows).toEqual([
      { id: A, plan: 'free' },
      { id: B, plan: 'free' },
    ]);
  });

  it('adds files to the realtime publication', async () => {
    const r = await db.query(`select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'files'`);
    expect(r.rows).toHaveLength(1);
  });
});

describe('create_pending_file', () => {
  it('inserts a pending row keyed under the owner', async () => {
    const f = await createPending(A);
    expect(f.status).toBe('pending');
    expect(f.r2_key).toBe(`${A}/${f.id}`);
  });

  it('enforces the active-file limit', async () => {
    await createPending(A, 1, undefined, 1000, 2);
    await createPending(A, 1, undefined, 1000, 2);
    await expect(createPending(A, 1, undefined, 1000, 2)).rejects.toThrow('QUOTA_FILES_EXCEEDED');
    // Another user is unaffected.
    await expect(createPending(B, 1, undefined, 1000, 2)).resolves.toBeTruthy();
  });

  it('enforces the total-bytes limit', async () => {
    await createPending(A, 600);
    await expect(createPending(A, 401)).rejects.toThrow('QUOTA_BYTES_EXCEEDED');
    await expect(createPending(A, 400)).resolves.toBeTruthy();
  });

  it('does not count expired files toward quota', async () => {
    const f = await createPending(A, 900);
    await db.query(`update public.files set created_at = now() - interval '2 hours', expires_at = now() - interval '1 minute' where id = $1`, [f.id]);
    await expect(createPending(A, 900)).resolves.toBeTruthy();
  });

  it('counts never-expiring files toward quota', async () => {
    await createPending(A, 900, 'null');
    await expect(createPending(A, 200)).rejects.toThrow('QUOTA_BYTES_EXCEEDED');
  });
});

describe('list_files', () => {
  it('returns only ready, unexpired files of the owner, newest first, paginated', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const f = await createPending(A);
      await db.query(
        `update public.files set status = 'ready', created_at = now() - make_interval(mins => $2) where id = $1`,
        [f.id, 30 - i],
      );
      ids.push(f.id);
    }
    await createPending(A); // pending: hidden
    const expired = await createPending(A);
    await db.query(
      `update public.files set status = 'ready', created_at = now() - interval '2 hours', expires_at = now() - interval '1 second' where id = $1`,
      [expired.id],
    );
    const other = await createPending(B);
    await db.query(`update public.files set status = 'ready' where id = $1`, [other.id]);

    const page1 = await db.query<{ id: string; created_at: Date }>('select * from public.list_files($1, 2)', [A]);
    expect(page1.rows.map((r) => r.id)).toEqual([ids[2], ids[1]]);

    const last = page1.rows[1]!;
    const page2 = await db.query<{ id: string }>('select * from public.list_files($1, 2, $2, $3)', [A, last.created_at, last.id]);
    expect(page2.rows.map((r) => r.id)).toEqual([ids[0]]);
  });
});

describe('files_due_for_cleanup', () => {
  it('selects expired files and stale pending uploads only', async () => {
    const fresh = await createPending(A);
    const expired = await createPending(A);
    await db.query(`update public.files set created_at = now() - interval '2 hours', expires_at = now() - interval '1 minute', status = 'ready' where id = $1`, [expired.id]);
    const stale = await createPending(A);
    await db.query(`update public.files set created_at = now() - interval '2 hours', expires_at = now() + interval '1 hour' where id = $1`, [stale.id]);
    const neverReady = await createPending(A, 10, 'null');
    await db.query(`update public.files set status = 'ready', created_at = now() - interval '2 hours' where id = $1`, [neverReady.id]);

    const r = await db.query<{ id: string }>(`select * from public.files_due_for_cleanup(100, interval '1 hour')`);
    const due = r.rows.map((x) => x.id).sort();
    expect(due).toEqual([expired.id, stale.id].sort());
    expect(due).not.toContain(fresh.id);
  });
});

describe('register_device', () => {
  const dev = '33333333-3333-4333-8333-333333333333';
  it('inserts, then updates for the same owner', async () => {
    const a = await db.query<{ name: string }>(`select * from public.register_device($1, $2, 'Mac', 'chrome')`, [A, dev]);
    expect(a.rows[0]!.name).toBe('Mac');
    const b = await db.query<{ name: string }>(`select * from public.register_device($1, $2, 'MacBook', 'chrome')`, [A, dev]);
    expect(b.rows[0]!.name).toBe('MacBook');
  });

  it('returns nothing when the id belongs to another user', async () => {
    await db.query(`select * from public.register_device($1, $2, 'Mac', 'chrome')`, [A, dev]);
    const r = await db.query(`select * from public.register_device($1, $2, 'Hijack', 'chrome')`, [B, dev]);
    expect(r.rows).toHaveLength(0);
  });
});

describe('row level security (as an authenticated client)', () => {
  it('lets a user read only their own files', async () => {
    await createPending(A);
    await createPending(B);
    await asUser(A, async () => {
      const r = await db.query<{ owner_id: string }>('select owner_id from public.files');
      expect(r.rows.map((x) => x.owner_id)).toEqual([A]);
    });
  });

  it('blocks direct inserts, updates and deletes', async () => {
    const f = await createPending(A);
    await asUser(A, async () => {
      await expect(
        db.query(`insert into public.files (id, owner_id, r2_key, name, mime_type, size_bytes) values (gen_random_uuid(), $1, 'x', 'x', 'a/b', 1)`, [A]),
      ).rejects.toThrow(/permission denied/);
      await expect(db.query(`update public.files set name = 'y' where id = $1`, [f.id])).rejects.toThrow(/permission denied/);
      await expect(db.query(`delete from public.files where id = $1`, [f.id])).rejects.toThrow(/permission denied/);
    });
  });

  it('blocks calling Worker-only functions', async () => {
    await asUser(A, async () => {
      await expect(
        db.query(`select public.create_pending_file($1, 'x', 'a/b', 1, null, 999999, 999)`, [A]),
      ).rejects.toThrow(/permission denied/);
      await expect(db.query(`select * from public.list_files($1, 10)`, [B])).rejects.toThrow(/permission denied/);
    });
  });
});
