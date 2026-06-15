/**
 * Quota math — the heart of the HYBRID model.
 *
 * A depositor's daily inference quota is their *pro-rata share* of the vault's
 * total daily Venice allowance, where the share is their fraction of total
 * vDIEM (ERC-4626 shares) supply:
 *
 *     quotaUsd = share * vaultAllowanceUsd
 *     share    = vdiem_balance(d, epochSnapshot) / total_vdiem_supply(epochSnapshot)
 *
 * INVARIANTS:
 * 1. share(d) = vDiemBalance(d, epochSnapshot) / totalVDiemSupply(epochSnapshot)
 * 2. SUM over all depositors of quotaUsd == vaultAllowanceUsd (no double-count)
 * 3. epochSnapshot = block at start of epoch (midnight UTC); fixed for the
 *    whole epoch.
 * 4. consumedUsd < quotaUsd at all times (enforced in completions route).
 *
 * Monetary exactness: USD is stored on the wire / in sqlite as integer
 * "micro-USD" (1e-6 USD). Floating USD is only ever used at the display edge.
 */

const SECONDS_PER_DAY = 86_400;
const SECONDS_PER_WEEK = 604_800;
const MICRO = 1_000_000;

export interface QuotaState {
  depositorAddress: `0x${string}`;
  epochId: number;
  vDiemBalanceAtEpoch: bigint;
  totalVDiemSupplyAtEpoch: bigint;
  vaultAllowanceUsd: number;
  consumedUsd: number;
  quotaUsd: number;
  remainingUsd: number;
}

/**
 * Core quota formula (spec §6). Returns the depositor's full daily quota in USD.
 *
 * Defensive against degenerate inputs:
 *  - totalSupply == 0      → 0 (nothing deposited yet)
 *  - vDiemBalance <= 0     → 0
 *  - vDiemBalance > total  → clamped to total (treated as 100%)
 *
 * The share is computed with a basis-points-precise BigInt division
 * (parts-per-billion) so the result is deterministic across machines.
 */
export function computeQuota(args: {
  vDiemBalance: bigint;
  totalSupply: bigint;
  vaultAllowanceUsd: number;
}): number {
  const totalSupply = args.totalSupply < 0n ? 0n : args.totalSupply;
  let vDiemBalance = args.vDiemBalance < 0n ? 0n : args.vDiemBalance;
  const allowance = args.vaultAllowanceUsd < 0 ? 0 : args.vaultAllowanceUsd;

  if (totalSupply === 0n || vDiemBalance === 0n) return 0;
  if (vDiemBalance > totalSupply) vDiemBalance = totalSupply;

  // share in parts-per-billion to retain precision before the float multiply.
  const sharePpb = (vDiemBalance * 1_000_000_000n) / totalSupply;
  return (Number(sharePpb) / 1_000_000_000) * allowance;
}

/** Share as a percentage (0..100), BigInt-precise, for display. */
export function sharePct(vDiemBalance: bigint, totalSupply: bigint): number {
  if (totalSupply <= 0n || vDiemBalance <= 0n) return 0;
  const b = vDiemBalance > totalSupply ? totalSupply : vDiemBalance;
  // ppm precision then scale to percent.
  return Number((b * 1_000_000n) / totalSupply) / 10_000;
}

/** Assemble the full QuotaState a depositor sees (spec §6 interface). */
export function buildQuotaState(args: {
  depositorAddress: `0x${string}`;
  epochId: number;
  vDiemBalanceAtEpoch: bigint;
  totalVDiemSupplyAtEpoch: bigint;
  vaultAllowanceUsd: number;
  consumedUsd: number;
}): QuotaState {
  const quotaUsd = computeQuota({
    vDiemBalance: args.vDiemBalanceAtEpoch,
    totalSupply: args.totalVDiemSupplyAtEpoch,
    vaultAllowanceUsd: args.vaultAllowanceUsd,
  });
  const consumedUsd = args.consumedUsd < 0 ? 0 : args.consumedUsd;
  const remainingUsd = Math.max(0, quotaUsd - consumedUsd);
  return {
    depositorAddress: args.depositorAddress,
    epochId: args.epochId,
    vDiemBalanceAtEpoch: args.vDiemBalanceAtEpoch,
    totalVDiemSupplyAtEpoch: args.totalVDiemSupplyAtEpoch,
    vaultAllowanceUsd: args.vaultAllowanceUsd,
    consumedUsd,
    quotaUsd,
    remainingUsd,
  };
}

/** True if a request costing `costUsd` fits within remaining quota. */
export function hasQuotaFor(state: QuotaState, costUsd: number): boolean {
  return costUsd <= state.remainingUsd + 1e-12; // tiny epsilon for float noise
}

// --- epoch / week helpers (integer, UTC) ----------------------------------

/** UTC day epoch id: floor(unixSeconds / 86400). */
export function epochIdFor(unixSeconds: number): number {
  return Math.floor(unixSeconds / SECONDS_PER_DAY);
}

/** UTC week id: floor(unixSeconds / 604800). */
export function weekIdFor(unixSeconds: number): number {
  return Math.floor(unixSeconds / SECONDS_PER_WEEK);
}

/** Start-of-epoch unix seconds (midnight UTC of that epoch). */
export function epochStartSeconds(epochId: number): number {
  return epochId * SECONDS_PER_DAY;
}

/** ISO-8601 string for the start of an epoch, e.g. "2026-06-06T00:00:00.000Z". */
export function epochStartIso(epochId: number): string {
  return new Date(epochStartSeconds(epochId) * 1000).toISOString();
}

// --- USD <-> micro-USD conversions -----------------------------------------

/** USD (float) → integer micro-USD. */
export function usdToMicro(usd: number): number {
  return Math.round(usd * MICRO);
}

/** Integer micro-USD → USD (float, for display). */
export function microToUsd(micro: number | bigint): number {
  return Number(micro) / MICRO;
}

/**
 * Format an 18-decimal vDIEM wei balance as a human-readable decimal string,
 * trimming trailing zeros (e.g. 10500000000000000000n → "10.5").
 */
export function formatVdiem18(wei: bigint): string {
  const neg = wei < 0n;
  const v = neg ? -wei : wei;
  const whole = v / 10n ** 18n;
  const frac = v % 10n ** 18n;
  let fracStr = frac.toString().padStart(18, '0').replace(/0+$/, '');
  const out = fracStr.length > 0 ? `${whole}.${fracStr}` : `${whole}`;
  return neg ? `-${out}` : out;
}
