// Live end-to-end test against a running Worker, real Supabase and real R2.
// Usage (from backend/workers):
//   pnpm e2e                                   # against `wrangler dev` on :8787
//   API_BASE=https://quickdrop-api.<sub>.workers.dev pnpm e2e
// Secrets are read from .dev.vars and never printed. A throwaway, pre-confirmed
// test user is created via the Supabase admin API and deleted at the end.
import { readFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { AwsClient } from 'aws4fetch';

const devVarsPath = process.argv[2] ?? new URL('../.dev.vars', import.meta.url);

const env = Object.fromEntries(
  readFileSync(devVarsPath, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && l.includes('='))
    .map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]),
);
const SUPABASE_URL = 'https://frhlfisnyxmbtplbthra.supabase.co';
const PUBLISHABLE = 'sb_publishable_sp-QC-Noi3q-EezB7fELsg_VS0RB638';
const API = process.env.API_BASE ?? 'http://localhost:8787';
const ACCOUNT = '74ae695f30f44861847e2ddea3934719';
const BUCKET = 'quickdrop-files';

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

const admin = createClient(SUPABASE_URL, env.SUPABASE_SECRET_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
const email = `quickdrop-e2e-${randomBytes(4).toString('hex')}@example.com`;
const password = randomBytes(24).toString('base64url');
let userId = null;

async function api(method, path, { token, body } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(API + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
  return { status: res.status, json };
}

async function listBucketKeys(prefix) {
  const aws = new AwsClient({ accessKeyId: env.R2_ACCESS_KEY_ID, secretAccessKey: env.R2_SECRET_ACCESS_KEY, service: 's3', region: 'auto' });
  const url = `https://${ACCOUNT}.r2.cloudflarestorage.com/${BUCKET}?list-type=2&prefix=${encodeURIComponent(prefix)}`;
  const res = await aws.fetch(url);
  const xml = await res.text();
  if (!res.ok) throw new Error(`list failed ${res.status}`);
  return [...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => m[1]);
}

try {
  // ---- setup ----
  const created = await admin.auth.admin.createUser({ email, password, email_confirm: true });
  if (created.error) throw new Error(`createUser: ${created.error.message}`);
  userId = created.data.user.id;
  check('create throwaway test user', true);

  const prof = await admin.from('profiles').select('id, plan').eq('id', userId).maybeSingle();
  check('sign-up trigger created a profile row', prof.data?.plan === 'free');

  const pub = createClient(SUPABASE_URL, PUBLISHABLE, { auth: { persistSession: false, autoRefreshToken: false } });
  const signin = await pub.auth.signInWithPassword({ email, password });
  if (signin.error) throw new Error(`signIn: ${signin.error.message}`);
  const token = signin.data.session.access_token;
  const alg = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString()).alg;
  check('sign in returns an asymmetric token', alg === 'ES256', alg);

  // ---- API basics ----
  check('GET /health', (await api('GET', '/health')).status === 200);
  check('no token -> 401', (await api('GET', '/v1/files')).status === 401);
  check('garbage token -> 401', (await api('GET', '/v1/files', { token: 'x.y.z' })).status === 401);

  // RLS from the client side: the user can read only own rows, cannot write.
  const userDb = createClient(SUPABASE_URL, PUBLISHABLE, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
  const ins = await userDb.from('files').insert({ id: randomUUID(), owner_id: userId, r2_key: 'x', name: 'x', mime_type: 'a/b', size_bytes: 1 });
  check('signed-in client cannot insert into files directly', !!ins.error, ins.error?.code);
  const rpc = await userDb.rpc('list_files', { p_owner: userId, p_limit: 1 });
  check('signed-in client cannot call Worker-only functions', !!rpc.error, rpc.error?.code);

  // ---- upload flow ----
  const content = `hello from QuickDrop e2e ${new Date().toISOString()} ✓\n`;
  const bytes = new TextEncoder().encode(content);
  const name = 'e2e résumé.txt';
  const create = await api('POST', '/v1/files', { token, body: { name, mimeType: 'text/plain', sizeBytes: bytes.length, expiry: '15m' } });
  check('POST /v1/files -> 201 pending', create.status === 201 && create.json?.file?.status === 'pending', String(create.status));
  const { file, uploadUrl, uploadHeaders } = create.json;

  const early = await api('POST', `/v1/files/${file.id}/complete`, { token });
  check('complete before upload -> 409 UPLOAD_INCOMPLETE', early.status === 409 && early.json?.error?.code === 'UPLOAD_INCOMPLETE');

  // Signed Content-Length / Content-Type must be enforced by R2 itself.
  const tooBig = await fetch(uploadUrl, { method: 'PUT', headers: uploadHeaders, body: new Uint8Array([...bytes, 1, 2, 3]) });
  check('R2 rejects upload LARGER than declared size', tooBig.status === 403, String(tooBig.status));
  const tooSmall = await fetch(uploadUrl, { method: 'PUT', headers: uploadHeaders, body: bytes.slice(0, 5) });
  check('R2 rejects upload SMALLER than declared size', tooSmall.status === 403, String(tooSmall.status));
  const wrongType = await fetch(uploadUrl, { method: 'PUT', headers: { 'content-type': 'text/html' }, body: bytes });
  check('R2 rejects upload with a different Content-Type', wrongType.status === 403, String(wrongType.status));

  const put = await fetch(uploadUrl, { method: 'PUT', headers: uploadHeaders, body: bytes });
  check('PUT exact bytes to presigned URL -> 200', put.status === 200, String(put.status));

  const done = await api('POST', `/v1/files/${file.id}/complete`, { token });
  check('complete -> ready', done.status === 200 && done.json?.file?.status === 'ready');

  const list = await api('GET', '/v1/files', { token });
  check('list shows the file', list.status === 200 && list.json?.files?.some((f) => f.id === file.id));

  // ---- preview / download ----
  const inline = await api('GET', `/v1/files/${file.id}/url`, { token });
  check('preview URL issued (inline)', inline.status === 200 && inline.json?.disposition === 'inline');
  const got = await fetch(inline.json.url);
  const gotText = await got.text();
  check('preview URL returns the exact content', got.status === 200 && gotText === content);
  check('R2 serves the signed Content-Type', (got.headers.get('content-type') || '').startsWith('text/plain'), got.headers.get('content-type'));
  check('Content-Disposition keeps the UTF-8 name', (got.headers.get('content-disposition') || '').includes("filename*=UTF-8''e2e%20r%C3%A9sum%C3%A9.txt"));

  const dl = await api('GET', `/v1/files/${file.id}/url?disposition=attachment`, { token });
  const dlRes = await fetch(dl.json.url);
  await dlRes.arrayBuffer();
  check('download URL -> attachment', (dlRes.headers.get('content-disposition') || '').startsWith('attachment'));

  const tampered = new URL(inline.json.url);
  tampered.searchParams.set('response-content-type', 'text/html');
  const tamperedRes = await fetch(tampered);
  await tamperedRes.arrayBuffer();
  check('R2 rejects a tampered signed URL', tamperedRes.status === 403, String(tamperedRes.status));

  // HTML is never rendered inline.
  const html = new TextEncoder().encode('<script>alert(1)</script>');
  const hc = await api('POST', '/v1/files', { token, body: { name: 'x.html', mimeType: 'text/html', sizeBytes: html.length, expiry: '15m' } });
  await fetch(hc.json.uploadUrl, { method: 'PUT', headers: hc.json.uploadHeaders, body: html });
  await api('POST', `/v1/files/${hc.json.file.id}/complete`, { token });
  const hu = await api('GET', `/v1/files/${hc.json.file.id}/url?disposition=inline`, { token });
  check('HTML is forced to attachment', hu.json?.disposition === 'attachment');

  // ---- devices ----
  const dev = await api('POST', '/v1/devices', { token, body: { id: randomUUID(), name: 'E2E Mac', platform: 'chrome' } });
  check('register device', dev.status === 200 && dev.json?.name === 'E2E Mac');

  // ---- delete ----
  for (const id of [file.id, hc.json.file.id]) {
    const del = await api('DELETE', `/v1/files/${id}`, { token });
    check(`delete ${id === file.id ? 'text' : 'html'} file -> 204`, del.status === 204);
  }
  const after = await api('GET', `/v1/files/${file.id}/url`, { token });
  check('deleted file -> 404', after.status === 404);
  const gone = await fetch(inline.json.url);
  await gone.arrayBuffer();
  check('old preview URL no longer returns the bytes', gone.status === 404, String(gone.status));
  const tomb = await admin.from('files').select('status').eq('id', file.id).maybeSingle();
  check('recent delete left a tombstone row', tomb.data?.status === 'deleted', tomb.data?.status);
  check('no objects left in R2 for this user', (await listBucketKeys(`${userId}/`)).length === 0);
} catch (err) {
  check('unexpected error', false, err instanceof Error ? err.message : String(err));
} finally {
  if (userId) {
    // Rows cascade with the user; the R2 prefix was verified empty above.
    const del = await admin.auth.admin.deleteUser(userId);
    check('delete throwaway test user', !del.error, del.error?.message);
    const leftover = await admin.from('files').select('id').eq('owner_id', userId);
    check('no file rows left for the test user', (leftover.data ?? []).length === 0);
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
}
