/**
 * On-chain reads (viem) against the DiemVault on Base.
 *
 * vDIEM is the vault's ERC-4626 share token, so `balanceOf` / `totalSupply`
 * are standard ERC-20 reads. We read them at the *epoch-snapshot block* (the
 * block at midnight UTC of the epoch) so a depositor's share is fixed for the
 * whole day and can't be gamed by transferring shares intraday.
 */

import { createPublicClient, http, type PublicClient } from 'viem';
import { base } from 'viem/chains';
import type { ProxyConfig } from './env.js';
import { epochStartSeconds } from './quota.js';

/** Minimal ERC-20 / ERC-4626 reads we need. */
const VAULT_ABI = [
  {
    type: 'function',
    name: 'balanceOf',
    stateMutability: 'view',
    inputs: [{ name: 'account', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    type: 'function',
    name: 'totalSupply',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'uint256' }],
  },
] as const;

export class Vault {
  private readonly client: PublicClient;
  private readonly cfg: ProxyConfig;
  /** Cache of epoch_id → snapshot block number (immutable once known). */
  private readonly epochBlockCache = new Map<number, bigint>();

  constructor(cfg: ProxyConfig, client?: PublicClient) {
    this.cfg = cfg;
    this.client =
      client ??
      (createPublicClient({
        chain: base,
        transport: http(cfg.baseRpcUrl),
      }) as PublicClient);
  }

  /** vDIEM balance of `depositor` at `blockNumber`. */
  async vDiemBalance(depositor: `0x${string}`, blockNumber?: bigint): Promise<bigint> {
    return this.client.readContract({
      address: this.cfg.vaultAddress,
      abi: VAULT_ABI,
      functionName: 'balanceOf',
      args: [depositor],
      blockNumber,
    });
  }

  /** Total vDIEM supply at `blockNumber`. */
  async totalVDiemSupply(blockNumber?: bigint): Promise<bigint> {
    return this.client.readContract({
      address: this.cfg.vaultAddress,
      abi: VAULT_ABI,
      functionName: 'totalSupply',
      blockNumber,
    });
  }

  /**
   * Block number at (approximately) the start of an epoch (midnight UTC).
   *
   * Binary-searches Base blocks for the latest block with
   * timestamp <= epochStart. Result is cached per epoch_id since it never
   * changes once the chain has moved past that timestamp.
   *
   * ⚠️ APPROXIMATE: returns the closest block at-or-before the target second.
   * Base's ~2s block time keeps the error tiny, but exact-second alignment is
   * not guaranteed.
   */
  async blockAtEpochStart(epochId: number): Promise<bigint> {
    const cached = this.epochBlockCache.get(epochId);
    if (cached !== undefined) return cached;

    const targetTs = BigInt(epochStartSeconds(epochId));
    let lo = 0n;
    let hi = await this.client.getBlockNumber();

    // If the target predates the chain, snapshot at genesis.
    const genesis = await this.client.getBlock({ blockNumber: 0n });
    if (genesis.timestamp >= targetTs) {
      this.epochBlockCache.set(epochId, 0n);
      return 0n;
    }

    // Binary search for the latest block with timestamp <= targetTs.
    let answer = 0n;
    while (lo <= hi) {
      const mid = (lo + hi) / 2n;
      const block = await this.client.getBlock({ blockNumber: mid });
      if (block.timestamp <= targetTs) {
        answer = mid;
        lo = mid + 1n;
      } else {
        if (mid === 0n) break;
        hi = mid - 1n;
      }
    }
    this.epochBlockCache.set(epochId, answer);
    return answer;
  }

  /**
   * The whole-vault daily Venice allowance (USD) for an epoch.
   *
   * ⚠️ INFERRED: the exact Venice query for "today's vault allowance" (the
   * billing / rate-limit endpoint shape) is NOT confirmed. v0 reads the value
   * from config (VAULT_DAILY_ALLOWANCE_USD, via cfg.vaultDailyAllowanceUsd).
   * PRODUCTION must fetch this live per epoch and ideally cache it in a config
   * table so the weekly attestation can prove which allowance was in force.
   *
   * TODO(v0.1): fetch live from Venice's rate-limit endpoint —
   *   GET {veniceBaseUrl}/api_keys/rate_limits
   * and cache the per-epoch value rather than reading a static env constant.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async vaultAllowanceForEpoch(_epochId: number): Promise<number> {
    return this.cfg.vaultDailyAllowanceUsd;
  }
}
