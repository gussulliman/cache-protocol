/**
 * Environment loader + central configuration.
 *
 * Kept dependency-light so it can be imported from tests without a populated
 * .env. `dotenv` is loaded lazily and only when a real .env is present; every
 * value has a safe default suitable for local / offline runs.
 *
 * Monetary quantities are USD. On the wire and in sqlite we store USD as
 * integer "micro-USD" (1e-6 USD) to stay exact — see lib/quota.ts.
 */

import { config as loadDotenv } from 'dotenv';

let dotenvLoaded = false;
function ensureDotenv(): void {
  if (dotenvLoaded) return;
  // Loads ./.env into process.env if present; no-op otherwise. Never throws.
  loadDotenv();
  dotenvLoaded = true;
}

export interface ProxyConfig {
  port: number;
  /** SIWE `domain` field clients must sign against. */
  siweDomain: string;
  /** SIWE `uri` / origin advertised in the message. */
  siweUri: string;
  /** Minutes a server-issued nonce remains valid. */
  siweNonceTtlMin: number;
  baseRpcUrl: string;
  chainId: number;
  vaultAddress: `0x${string}`;
  /** Whole-vault daily Venice allowance in USD. */
  vaultDailyAllowanceUsd: number;
  /** Minimum vDIEM (wei) required to provision a key. */
  minVDiemWei: bigint;
  veniceBaseUrl: string;
  /** Empty string => offline stub upstream (dev/CI). */
  veniceApiKey: string;
  ledgerDbPath: string;
  /**
   * Comma-separated browser origins allowed by CORS, or '*'. The dapp runs on
   * a different origin (Vercel) than the proxy (Railway), so without this the
   * browser preflight fails and every /v1 call surfaces as "Failed to fetch".
   * Bearer-token auth, no cookies — a permissive default is safe.
   */
  corsOrigins: string;
}

function env(name: string, fallback: string): string {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v;
}

/**
 * Build a config. Reads process.env (loading .env first) and applies any
 * explicit overrides last. Tests pass overrides and never touch the env.
 */
export function loadConfig(overrides: Partial<ProxyConfig> = {}): ProxyConfig {
  ensureDotenv();
  return {
    port: Number(env('PORT', '8787')),
    siweDomain: env('SIWE_DOMAIN', 'cache.puttowork.co'),
    siweUri: env('SIWE_URI', 'https://cache.puttowork.co'),
    siweNonceTtlMin: Number(env('SIWE_NONCE_TTL_MIN', '5')),
    baseRpcUrl: env('BASE_RPC_URL', 'https://mainnet.base.org'),
    chainId: Number(env('CHAIN_ID', '8453')),
    vaultAddress: env(
      'VAULT_ADDRESS',
      '0xa5A9E6D38Ff4b20e99f80039eD637EE1CC521cd2',
    ) as `0x${string}`,
    vaultDailyAllowanceUsd: Number(env('VAULT_DAILY_ALLOWANCE_USD', '50.0')),
    minVDiemWei: BigInt(env('MIN_VDIEM_WEI', '1')),
    veniceBaseUrl: env('VENICE_BASE_URL', 'https://api.venice.ai/api/v1'),
    // Intentionally empty by default — empty key forces the offline stub upstream.
    veniceApiKey: env('VENICE_API_KEY', ''),
    ledgerDbPath: env('LEDGER_DB_PATH', './data/ledger.db'),
    corsOrigins: env('CORS_ORIGINS', '*'),
    ...overrides,
  };
}
