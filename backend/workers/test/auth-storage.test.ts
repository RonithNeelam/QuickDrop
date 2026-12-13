import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { supabaseTokenVerifier } from '../src/auth.ts';
import type { Env } from '../src/env.ts';
import { r2ObjectStore } from '../src/storage.ts';

// ---- JWT verification against a fake Supabase JWKS endpoint ----

const PROJECT = 'https://testproj.supabase.co';
const ISSUER = `${PROJECT}/auth/v1`;
const SUB = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
let privateKey: CryptoKey;
let otherKey: CryptoKey;

beforeAll(async () => {
  const kp = await generateKeyPair('ES256', { extractable: true });
  privateKey = kp.privateKey;
  otherKey = (await generateKeyPair('ES256')).privateKey;
  const jwk = { ...(await exportJWK(kp.publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === `${ISSUER}/.well-known/jwks.json`) {
      return new Response(JSON.stringify({ keys: [jwk] }), { headers: { 'content-type': 'application/json' } });
    }
    if (url === `https://down.supabase.co/auth/v1/.well-known/jwks.json`) {
      return new Response('upstream error', { status: 503 });
    }
    return new Response('not found', { status: 404 });
  });
});

afterAll(() => vi.unstubAllGlobals());

function token(claims: JWTPayload = {}, opts: { key?: CryptoKey; exp?: string; iss?: string; aud?: string } = {}) {
  return new SignJWT({ role: 'authenticated', ...claims })
    .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
    .setSubject(SUB)
    .setIssuer(opts.iss ?? ISSUER)
    .setAudience(opts.aud ?? 'authenticated')
    .setIssuedAt()
    .setExpirationTime(opts.exp ?? '1h')
    .sign(opts.key ?? privateKey);
}

describe('supabaseTokenVerifier', () => {
  const verifier = supabaseTokenVerifier(`${PROJECT}/`); // trailing slash is tolerated

  it('accepts a valid user token', async () => {
    await expect(verifier.verify(await token())).resolves.toEqual({ id: SUB });
  });

  it.each([
    ['wrong signing key', () => token({}, { key: otherKey })],
    ['expired', () => token({}, { exp: '-1m' })],
    ['wrong issuer', () => token({}, { iss: 'https://evil.supabase.co/auth/v1' })],
    ['wrong audience', () => token({}, { aud: 'anon' })],
    ['anon role', () => token({ role: 'anon' })],
    ['anonymous user', () => token({ is_anonymous: true })],
    ['garbage', async () => 'not.a.jwt'],
    ['alg none', async () => `${btoa('{"alg":"none"}')}.${btoa(JSON.stringify({ sub: SUB, role: 'authenticated' }))}.`],
  ])('rejects %s', async (_name, make) => {
    await expect(verifier.verify(await make())).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('treats an unreachable key endpoint as a server error, not a bad token', async () => {
    // A fresh project URL so no keys are cached; its JWKS endpoint returns 503.
    const down = supabaseTokenVerifier('https://down.supabase.co');
    const t = await token({}, { iss: 'https://down.supabase.co/auth/v1' });
    const err = await down.verify(t).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as { code?: string }).code).not.toBe('UNAUTHORIZED');
  });
});

// ---- Presigned URLs (real SigV4 signing, no network) ----

describe('r2ObjectStore presigning', () => {
  const env = {
    R2_ACCOUNT_ID: 'acct123',
    R2_BUCKET_NAME: 'quickdrop-files',
    R2_ACCESS_KEY_ID: 'AKIDEXAMPLE',
    R2_SECRET_ACCESS_KEY: 'secret',
  } as Env;
  const store = r2ObjectStore(env);

  it('signs PUT URLs with expiry and the content-type header', async () => {
    const { url, headers } = await store.presignPut('user/file', 'image/png', 1234, 900);
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe('https://acct123.r2.cloudflarestorage.com/quickdrop-files/user/file');
    expect(u.searchParams.get('X-Amz-Expires')).toBe('900');
    // Size and type are part of the signature: a different body length or type is rejected by R2.
    expect(u.searchParams.get('X-Amz-SignedHeaders')).toBe('content-length;content-type;host');
    expect(u.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
    expect(headers).toEqual({ 'content-type': 'image/png' });
  });

  it('signs GET URLs with response overrides', async () => {
    const url = await store.presignGet('user/file', {
      contentType: 'application/pdf',
      contentDisposition: 'inline; filename="a.pdf"',
      ttlSeconds: 300,
    });
    const u = new URL(url);
    expect(u.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(u.searchParams.get('response-content-type')).toBe('application/pdf');
    expect(u.searchParams.get('response-content-disposition')).toBe('inline; filename="a.pdf"');
    expect(u.searchParams.get('X-Amz-SignedHeaders')).toBe('host');
  });
});
