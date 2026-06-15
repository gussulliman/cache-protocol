/// Client for the cache. inference proxy (HYBRID Sprint 5 backend).
///
/// Every call targets `NEXT_PUBLIC_PROXY_BASE_URL` (default localhost:3000 in
/// dev) — we NEVER hardcode a production proxy. The depositor authenticates
/// exactly once via SIWE to mint a bearer key; thereafter the bearer key is the
/// only credential. See agent/cache-hybrid-sprint5-spec.md for the contract.

import { SiweMessage } from "siwe";

/// Base URL of the proxy. Configurable so dev/CI never hit a real proxy.
export const PROXY_BASE_URL =
  process.env.NEXT_PUBLIC_PROXY_BASE_URL || "http://localhost:3000";

/// SIWE `domain` the proxy verifies against. In production this is the proxy's
/// configured SIWE_DOMAIN; in the browser we default to the current host.
function siweDomain(): string {
  if (process.env.NEXT_PUBLIC_SIWE_DOMAIN) return process.env.NEXT_PUBLIC_SIWE_DOMAIN;
  if (typeof window !== "undefined") return window.location.host;
  return "cache.puttowork.co";
}

function siweUri(): string {
  if (process.env.NEXT_PUBLIC_SIWE_URI) return process.env.NEXT_PUBLIC_SIWE_URI;
  if (typeof window !== "undefined") return window.location.origin;
  return "https://cache.puttowork.co";
}

/// Base chain id. Matches the proxy default (8453).
export const PROXY_CHAIN_ID = Number(process.env.NEXT_PUBLIC_CHAIN_ID || "8453");

/// The fixed authorization statement the proxy expects (keep in sync with
/// proxy/src/lib/auth.ts DEFAULT_STATEMENT).
export const SIWE_STATEMENT =
  "I authorize cache. to issue an API key tied to my vDIEM deposit. This key meters my self-consumption against my proportional share of the vault allowance.";

// ─── response shapes ──────────────────────────────────────────────────────────

export type NonceResponse = { nonce: string; ttlSeconds: number };

export type SetupResponse = {
  apiKey: string;
  depositorAddress: `0x${string}`;
  currentQuota: {
    epoch_id: number;
    vdiem_balance_wei: string;
    quota_usd: number;
  };
  message: string;
};

export type AccountResponse = {
  depositor: `0x${string}`;
  vdiem_balance: string;
  share_pct: number;
  epoch_id: number;
  epoch_start: string;
  vault_allowance_today: number;
  your_quota_today: number;
  your_used_today: number;
  your_remaining_today: number;
  weekly_root_status: {
    current_week: number;
    last_published: number | null;
    ipfs_pointer: string | null;
  };
};

// ─── low-level fetch helpers ────────────────────────────────────────────────

async function asError(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: string };
    if (body?.error) return body.error;
  } catch {
    /* fall through */
  }
  return `request failed (${res.status})`;
}

/// POST /v1/setup/nonce → returns a fresh single-use SIWE nonce.
export async function fetchNonce(): Promise<NonceResponse> {
  const res = await fetch(`${PROXY_BASE_URL}/v1/setup/nonce`, {
    method: "POST",
    headers: { "content-type": "application/json" },
  });
  if (!res.ok) throw new Error(await asError(res));
  return (await res.json()) as NonceResponse;
}

/// Build the SIWE message a depositor signs to provision a key. Mirrors the
/// proxy's `buildSiweMessage`, so `verifySiwe` accepts it unchanged.
export function buildSiweMessage(address: `0x${string}`, nonce: string, ttlSeconds: number): string {
  const issuedAt = new Date();
  const expirationTime = new Date(issuedAt.getTime() + Math.max(60, ttlSeconds) * 1000);
  const msg = new SiweMessage({
    domain: siweDomain(),
    address,
    statement: SIWE_STATEMENT,
    uri: siweUri(),
    version: "1",
    chainId: PROXY_CHAIN_ID,
    nonce,
    issuedAt: issuedAt.toISOString(),
    expirationTime: expirationTime.toISOString(),
  });
  return msg.prepareMessage();
}

/// POST /v1/setup with the signed SIWE message → returns the API key ONCE.
export async function postSetup(siweMessage: string, signature: string): Promise<SetupResponse> {
  const res = await fetch(`${PROXY_BASE_URL}/v1/setup`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ siweMessage, signature }),
  });
  if (!res.ok) throw new Error(await asError(res));
  return (await res.json()) as SetupResponse;
}

/// GET /v1/account with the bearer key → current quota + usage state.
export async function fetchAccount(apiKey: string): Promise<AccountResponse> {
  const res = await fetch(`${PROXY_BASE_URL}/v1/account`, {
    headers: { authorization: `Bearer ${apiKey}` },
  });
  if (!res.ok) throw new Error(await asError(res));
  return (await res.json()) as AccountResponse;
}

/// POST /v1/revoke with the bearer key → revoke this key server-side.
export async function postRevoke(apiKey: string): Promise<void> {
  const res = await fetch(`${PROXY_BASE_URL}/v1/revoke`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}` },
  });
  if (!res.ok) throw new Error(await asError(res));
}

/// Public base URL a depositor points their Venice-compatible client at.
export const INFERENCE_BASE_URL = `${PROXY_BASE_URL}/v1`;
