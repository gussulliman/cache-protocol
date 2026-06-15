/**
 * API key generation + hashing.
 *
 * A key is `cache_sk_<base64url(32 random bytes)>`. We never persist the raw
 * key — only its SHA-256 hex digest. The key is shown to the depositor exactly
 * once at setup time.
 */

import { randomBytes, createHash, randomUUID } from 'node:crypto';

export const KEY_PREFIX = 'cache_sk_';

export interface GeneratedKey {
  /** The full secret to hand to the depositor once. */
  apiKey: string;
  /** SHA-256 hex digest stored in the ledger. */
  keyHash: string;
}

/** Generate a fresh API key + its storage hash. */
export function generateApiKey(): GeneratedKey {
  const raw = randomBytes(32).toString('base64url');
  const apiKey = `${KEY_PREFIX}${raw}`;
  return { apiKey, keyHash: hashApiKey(apiKey) };
}

/** SHA-256 hex of an API key. Deterministic — used for lookup + storage. */
export function hashApiKey(apiKey: string): string {
  return createHash('sha256').update(apiKey, 'utf8').digest('hex');
}

/** Shape-check a presented bearer token before hashing/looking it up. */
export function looksLikeApiKey(token: string): boolean {
  return typeof token === 'string' && token.startsWith(KEY_PREFIX) && token.length > KEY_PREFIX.length + 16;
}

/** Extract a bearer token from an Authorization header value. */
export function parseBearer(authHeader: string | undefined | null): string | null {
  if (!authHeader) return null;
  const m = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return m ? m[1].trim() : null;
}

/** Fresh request id for the audit log. */
export function newRequestId(): string {
  return randomUUID();
}
