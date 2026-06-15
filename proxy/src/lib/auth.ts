/**
 * SIWE (EIP-4361) authentication for the one-time setup flow.
 *
 * Setup is the ONLY place a wallet signature is required. The depositor signs a
 * server-issued, single-use, short-lived nonce; on success we issue a bearer
 * API key. Every subsequent request uses the bearer key — never a signature.
 *
 * Verification checks, in order:
 *   1. message parses as a SIWE message
 *   2. domain matches our expected domain (anti-phishing)
 *   3. chainId matches (Base = 8453)
 *   4. expirationTime present and in the future
 *   5. nonce is server-issued, unexpired, and unused (single-use)
 *   6. signature is valid for the message's address
 * The nonce is only consumed (burned) on full success, so a bad signature
 * doesn't waste a depositor's nonce.
 */

import { SiweMessage, generateNonce } from 'siwe';

export const DEFAULT_STATEMENT =
  'I authorize cache. to issue an API key tied to my vDIEM deposit. This key meters my self-consumption against my proportional share of the vault allowance.';

/** In-memory single-use nonce store with TTL. */
export class NonceStore {
  private store = new Map<string, number>(); // nonce → expiresAtMs
  constructor(private readonly ttlMs: number) {}

  /** Issue a fresh nonce valid for `ttlMs`. */
  issue(nowMs: number): string {
    this.purge(nowMs);
    const nonce = generateNonce();
    this.store.set(nonce, nowMs + this.ttlMs);
    return nonce;
  }

  /** True if the nonce exists and hasn't expired (does not consume it). */
  isValid(nonce: string, nowMs: number): boolean {
    const exp = this.store.get(nonce);
    return exp !== undefined && exp > nowMs;
  }

  /** Burn a nonce so it can never be reused. */
  consume(nonce: string): void {
    this.store.delete(nonce);
  }

  /** Drop expired nonces. */
  purge(nowMs: number): void {
    for (const [n, exp] of this.store) {
      if (exp <= nowMs) this.store.delete(n);
    }
  }

  get size(): number {
    return this.store.size;
  }
}

export interface VerifyArgs {
  message: string;
  signature: string;
  expectedDomain: string;
  expectedChainId: number;
  nonceStore?: NonceStore;
  /** Override "now" for deterministic tests. */
  nowMs?: number;
}

export interface VerifyResult {
  success: boolean;
  address?: `0x${string}`;
  error?: string;
}

/** Verify a SIWE message + signature. Returns the recovered address on success. */
export async function verifySiwe(args: VerifyArgs): Promise<VerifyResult> {
  const nowMs = args.nowMs ?? Date.now();

  let siwe: SiweMessage;
  try {
    siwe = new SiweMessage(args.message);
  } catch {
    return { success: false, error: 'malformed SIWE message' };
  }

  if (siwe.domain !== args.expectedDomain) {
    return { success: false, error: `domain mismatch (expected ${args.expectedDomain})` };
  }
  if (siwe.chainId !== args.expectedChainId) {
    return { success: false, error: `chainId mismatch (expected ${args.expectedChainId})` };
  }
  if (!siwe.expirationTime) {
    return { success: false, error: 'missing expirationTime' };
  }
  if (new Date(siwe.expirationTime).getTime() <= nowMs) {
    return { success: false, error: 'message expired' };
  }
  if (args.nonceStore && !args.nonceStore.isValid(siwe.nonce, nowMs)) {
    return { success: false, error: 'invalid or expired nonce' };
  }

  try {
    const res = await siwe.verify({
      signature: args.signature,
      domain: args.expectedDomain,
      time: new Date(nowMs).toISOString(),
    });
    if (!res.success) {
      return { success: false, error: res.error?.type ?? 'signature verification failed' };
    }
  } catch (e: any) {
    return { success: false, error: e?.error?.type ?? e?.message ?? 'signature verification failed' };
  }

  // Burn the nonce only after full success.
  if (args.nonceStore) args.nonceStore.consume(siwe.nonce);
  return { success: true, address: siwe.address as `0x${string}` };
}

/**
 * Build a SIWE message string. Used by the client and by tests to produce a
 * signable message that `verifySiwe` will accept.
 */
export function buildSiweMessage(params: {
  address: `0x${string}`;
  domain: string;
  uri: string;
  chainId: number;
  nonce: string;
  statement?: string;
  issuedAt?: string;
  expirationTime?: string;
}): string {
  const msg = new SiweMessage({
    domain: params.domain,
    address: params.address,
    statement: params.statement ?? DEFAULT_STATEMENT,
    uri: params.uri,
    version: '1',
    chainId: params.chainId,
    nonce: params.nonce,
    issuedAt: params.issuedAt,
    expirationTime: params.expirationTime,
  });
  return msg.prepareMessage();
}
