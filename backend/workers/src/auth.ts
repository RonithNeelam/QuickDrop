import { createRemoteJWKSet, errors, jwtVerify } from 'jose';
import { isUuid } from '@quickdrop/validation';
import { ApiError } from './errors.ts';
import type { TokenVerifier } from './ports.ts';

// One JWKS resolver per project URL, kept for the isolate's lifetime. jose caches
// the fetched keys and only refetches on an unknown `kid` (key rotation).
const jwksByProject = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

/**
 * Verifies Supabase Auth access tokens locally against the project's public
 * signing keys (asymmetric JWT signing keys must be enabled in Supabase).
 * No call to Supabase per request, only an occasional JWKS fetch.
 */
export function supabaseTokenVerifier(supabaseUrl: string): TokenVerifier {
  const base = supabaseUrl.replace(/\/+$/, '');
  let jwks = jwksByProject.get(base);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(`${base}/auth/v1/.well-known/jwks.json`));
    jwksByProject.set(base, jwks);
  }
  const keySet = jwks;

  return {
    async verify(token) {
      let payload;
      try {
        ({ payload } = await jwtVerify(token, keySet, {
          issuer: `${base}/auth/v1`,
          audience: 'authenticated',
          algorithms: ['ES256', 'RS256'],
        }));
      } catch (err) {
        // Can't reach Supabase's key endpoint: a server problem, not a bad token.
        // Surfacing it as 401 would make clients sign the user out.
        if (err instanceof errors.JWKSTimeout) throw err;
        if (err instanceof errors.JOSEError) throw new ApiError('UNAUTHORIZED', 'Invalid or expired token');
        throw err;
      }

      if (payload.role !== 'authenticated' || !isUuid(payload.sub)) {
        throw new ApiError('UNAUTHORIZED', 'Token is not a signed-in user');
      }
      if (payload.is_anonymous === true) {
        throw new ApiError('UNAUTHORIZED', 'Anonymous sessions are not allowed');
      }
      return { id: payload.sub };
    },
  };
}
