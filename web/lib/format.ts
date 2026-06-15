import { formatUnits } from "viem";

/// ─── vDIEM decimals: read this before touching any amount math ────────────
///
/// On-chain decimals of each token we display.
///
/// DIEM is a standard ERC-20 with 18 decimals.
///
/// vDIEM is the vault's ERC-4626 share token. OpenZeppelin's ERC4626 sets the
/// share decimals to `asset.decimals() + _decimalsOffset()`. We use
/// `_decimalsOffset() = 6` (OZ's defence against the first-depositor "donation"
/// inflation attack — a non-zero offset makes the share price impossible to
/// manipulate to a profitable rounding boundary). DIEM is 18dp, so
///   vDIEM decimals = 18 + 6 = 24.
///
/// Why the rate looks like 1.0, not 1,000,000:
/// The 10^6 offset appears on BOTH sides of every conversion and cancels at the
/// human-readable layer. At an empty/fresh vault the share rate is exactly
/// **1.0** — 0.1 DIEM deposited mints raw shares of 1e23, which `decimals()=24`
/// renders as "0.1 vDIEM", not "100,000 vDIEM". (Internally OZ adds +1 virtual
/// asset and +10^6 virtual shares; see the share-rate calc in lib/hooks.ts.)
/// Yield raises the rate above 1.0; the offset never shows up to a human.
///
/// `formatDiem` and `formatVDiem` are therefore NOT interchangeable — they
/// divide by 10^18 vs 10^24. The trap that commit 8acebbf fixed: the UI had
/// hardcoded 18 decimals everywhere, so a 0.1-vDIEM balance rendered as
/// "100,000 vDIEM". Parse + format both used 18, so round-trips self-cancelled
/// and looked fine — but a user reading "0.1 vDIEM" in MetaMask (which reads
/// `vault.decimals()=24`) and typing 0.1 into our redeem field would have
/// parsed at 18 decimals and burned one-millionth of their position. Always
/// match `vault.decimals()` (24) for shares and 18 for the DIEM asset.
export const DIEM_DECIMALS = 18;
export const VDIEM_DECIMALS = 24;
export const USDC_DECIMALS = 6;

/// Generic token-amount formatter.
function format(v: bigint | undefined, decimals: number, dp: number): string {
  if (v === undefined) return "—";
  const s = formatUnits(v, decimals);
  const num = Number(s);
  return num.toLocaleString(undefined, {
    minimumFractionDigits: dp,
    maximumFractionDigits: dp,
  });
}

/// Format DIEM (18 decimals) as a human-readable string.
/// e.g. formatDiem(123456789012345678901n) → "123.4568"
export function formatDiem(v: bigint | undefined, dp = 4): string {
  return format(v, DIEM_DECIMALS, dp);
}

/// Format vDIEM (24 decimals) — the vault's ERC-4626 share token. NOT
/// interchangeable with formatDiem(): vDIEM uses the OZ decimalsOffset so
/// 0.1 DIEM deposited mints raw shares of 1e23, which displays as 0.1 vDIEM.
/// See DIEM_DECIMALS / VDIEM_DECIMALS comment above.
export function formatVDiem(v: bigint | undefined, dp = 4): string {
  return format(v, VDIEM_DECIMALS, dp);
}

/// USDC (6 decimals).
export function formatUsdc(v: bigint | undefined, dp = 2): string {
  return format(v, USDC_DECIMALS, dp);
}

/// Format USD value (assumes the number is already in USD, not microUSD).
export function formatUsd(usd: number | undefined, dp = 2): string {
  if (usd === undefined) return "—";
  return "$" + usd.toLocaleString(undefined, {
    minimumFractionDigits: dp,
    maximumFractionDigits: dp,
  });
}

/// Truncate an Ethereum address for display: 0x1234…abcd
export function shortAddress(addr: string | undefined): string {
  if (!addr) return "—";
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

/// Format seconds-from-now as human-readable: "3h 14m", "12h 5m", "2d 4h"
export function formatDuration(seconds: number): string {
  if (seconds <= 0) return "ready";
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

