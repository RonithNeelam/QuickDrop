import { describe, expect, it } from 'vitest';
import { ApiClientError, createApiClient } from '../src/index.ts';

interface Call {
  url: string;
  init: RequestInit;
}

function setup(responses: Array<Response | Error>, token: string | null = 'tok') {
  const calls: Call[] = [];
  const queue = [...responses];
  const client = createApiClient({
    baseUrl: 'https://api.test/',
    getAccessToken: async () => token,
    fetch: async (input, init) => {
      calls.push({ url: String(input), init: init ?? {} });
      const next = queue.shift();
      if (!next) throw new Error('no response queued');
      if (next instanceof Error) throw next;
      return next;
    },
  });
  return { client, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const file = (id: string) => ({
  id,
  name: `${id}.txt`,
  mimeType: 'text/plain',
  sizeBytes: 1,
  status: 'ready',
  createdAt: '2026-12-12T00:00:00.000000+00:00',
  expiresAt: null,
  uploadedAt: '2026-12-12T00:00:00.000000+00:00',
});

describe('createApiClient', () => {
  it('sends the bearer token and JSON body, without a double slash', async () => {
    const { client, calls } = setup([json({ file: file('a'), uploadUrl: 'u', uploadHeaders: {}, uploadUrlExpiresAt: 'x' }, 201)]);
    await client.createUpload({ name: 'a.txt', mimeType: 'text/plain', sizeBytes: 1, expiry: '1h' });
    expect(calls[0]!.url).toBe('https://api.test/v1/files');
    expect(calls[0]!.init.method).toBe('POST');
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer tok');
    expect(headers['content-type']).toBe('application/json');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ name: 'a.txt', mimeType: 'text/plain', sizeBytes: 1, expiry: '1h' });
  });

  it('does not send a content-type or body on GET', async () => {
    const { client, calls } = setup([json({ files: [], nextCursor: null })]);
    await client.listFiles();
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers['content-type']).toBeUndefined();
    expect(calls[0]!.init.body).toBeUndefined();
  });

  it('fails as UNAUTHORIZED without calling the network when signed out', async () => {
    const { client, calls } = setup([], null);
    await expect(client.listFiles()).rejects.toMatchObject({ code: 'UNAUTHORIZED', status: 401 });
    expect(calls).toHaveLength(0);
  });

  it('maps API error bodies to their code', async () => {
    const { client } = setup([json({ error: { code: 'QUOTA_BYTES_EXCEEDED', message: 'full' } }, 409)]);
    const err = await client.createUpload({ name: 'a', mimeType: 'a/b', sizeBytes: 1, expiry: '1h' }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err).toMatchObject({ code: 'QUOTA_BYTES_EXCEEDED', status: 409, message: 'full' });
  });

  it('falls back to a code from the status for non-JSON or unknown errors', async () => {
    const { client } = setup([
      new Response('<html>bad gateway</html>', { status: 502 }),
      json({ error: { code: 'SOMETHING_NEW', message: 'x' } }, 429),
      new Response('', { status: 401 }),
    ]);
    await expect(client.listFiles()).rejects.toMatchObject({ code: 'INTERNAL', status: 502 });
    await expect(client.listFiles()).rejects.toMatchObject({ code: 'RATE_LIMITED', status: 429 });
    await expect(client.listFiles()).rejects.toMatchObject({ code: 'UNAUTHORIZED', status: 401 });
  });

  it('reports a thrown fetch as NETWORK with status 0', async () => {
    const { client } = setup([new TypeError('Failed to fetch')]);
    await expect(client.listFiles()).rejects.toMatchObject({ code: 'NETWORK', status: 0 });
  });

  it('treats an OK response with an invalid body as INTERNAL', async () => {
    const { client } = setup([new Response('not json', { status: 200 })]);
    await expect(client.listFiles()).rejects.toMatchObject({ code: 'INTERNAL' });
  });

  it('returns undefined for 204 (delete)', async () => {
    const { client, calls } = setup([new Response(null, { status: 204 })]);
    await expect(client.deleteFile('a b/c')).resolves.toBeUndefined();
    expect(calls[0]!.url).toBe('https://api.test/v1/files/a%20b%2Fc');
    expect(calls[0]!.init.method).toBe('DELETE');
  });

  it('builds the URL and list query strings', async () => {
    const { client, calls } = setup([
      json({ url: 'u', expiresAt: 'e', disposition: 'inline' }),
      json({ files: [], nextCursor: null }),
    ]);
    await client.getFileUrl('id1', 'inline');
    await client.listFiles({ limit: 10, cursor: 'abc=' });
    expect(calls[0]!.url).toBe('https://api.test/v1/files/id1/url?disposition=inline');
    expect(calls[1]!.url).toBe('https://api.test/v1/files?limit=10&cursor=abc%3D');
  });

  it('listAllFiles follows cursors until there are no more pages', async () => {
    const { client, calls } = setup([
      json({ files: [file('a'), file('b')], nextCursor: 'c1' }),
      json({ files: [file('c')], nextCursor: null }),
    ]);
    const { listAllFiles } = client; // works detached from the client object
    const files = await listAllFiles();
    expect(files.map((f) => f.id)).toEqual(['a', 'b', 'c']);
    expect(calls[0]!.url).toBe('https://api.test/v1/files?limit=100');
    expect(calls[1]!.url).toBe('https://api.test/v1/files?limit=100&cursor=c1');
  });
});
