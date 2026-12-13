import { AwsClient } from 'aws4fetch';
import type { Env } from './env.ts';
import type { ObjectStore } from './ports.ts';

/**
 * R2 access in two flavours:
 *  - Presigned S3-API URLs (signed with an R2 API token) so clients move bytes
 *    straight to/from R2 and file data never passes through the Worker.
 *  - The R2 binding (env.FILES) for the Worker's own HEAD/DELETE calls.
 */
export function r2ObjectStore(env: Env): ObjectStore {
  const aws = new AwsClient({
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    service: 's3',
    region: 'auto',
  });
  const base = `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${encodeURIComponent(env.R2_BUCKET_NAME)}/`;
  const objectUrl = (key: string) => new URL(base + key.split('/').map(encodeURIComponent).join('/'));

  return {
    async presignPut(key, contentType, sizeBytes, ttlSeconds) {
      const url = objectUrl(key);
      url.searchParams.set('X-Amz-Expires', String(ttlSeconds));
      // allHeaders: sign Content-Type and Content-Length too (aws4fetch skips
      // them by default), so the client must upload exactly the type and number
      // of bytes the Worker approved and charged to quota.
      const signed = await aws.sign(
        new Request(url, {
          method: 'PUT',
          headers: { 'content-type': contentType, 'content-length': String(sizeBytes) },
        }),
        { aws: { signQuery: true, allHeaders: true } },
      );
      // Clients set Content-Length automatically from the body (browsers forbid
      // setting it by hand), so only Content-Type is handed back.
      return { url: signed.url, headers: { 'content-type': contentType } };
    },

    async presignGet(key, { contentType, contentDisposition, ttlSeconds }) {
      const url = objectUrl(key);
      url.searchParams.set('X-Amz-Expires', String(ttlSeconds));
      url.searchParams.set('response-content-type', contentType);
      url.searchParams.set('response-content-disposition', contentDisposition);
      url.searchParams.set('response-cache-control', `private, max-age=${ttlSeconds}`);
      const signed = await aws.sign(new Request(url, { method: 'GET' }), { aws: { signQuery: true } });
      return signed.url;
    },

    async head(key) {
      const obj = await env.FILES.head(key);
      return obj ? { size: obj.size } : null;
    },

    async delete(keys) {
      if (keys.length === 0) return;
      if (keys.length > 1000) throw new Error('R2 delete accepts at most 1000 keys per call');
      await env.FILES.delete(keys);
    },
  };
}
