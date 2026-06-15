"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useAccount, useBytecode, usePublicClient, useReadContract, useReadContracts } from "wagmi";
import { DIEM_ADDRESS, USDC_ADDRESS, USDC_DIEM_POOL, VAULT_ADDRESS, VAULT_IS_CONFIGURED } from "./wagmi";
import { erc20Abi, slipStreamPoolAbi, vaultAbi } from "./abi";
import { fetchAccount, type AccountResponse } from "./inference";
import {
  buildTvlSeries,
  parseOnchainStats,
  VAULT_DEPLOY_BLOCK,
  type BatchLifecycleEvent,
  type DepositEvent,
  type HarvestEvent,
  type OnchainSnapshot,
  type RedeemRequestEvent,
  type TvlPoint,
  type UsdcInflow,
} from "./onchain-stats";

// The event-row types originated in this module and the dashboard/components
// import them from "@/lib/hooks" — re-export from their new shared home (they
// moved to onchain-stats.ts so the server route can build the same rows).
export type {
  BatchLifecycleEvent,
  DepositEvent,
  HarvestEvent,
  RedeemRequestEvent,
  TvlPoint,
  UsdcInflow,
} from "./onchain-stats";

// ─── Chunked log scanning (client-side; useHarvestEvents only) ───────────────
//
// Public Base RPCs cap eth_getLogs block ranges: base.publicnode.com (our
// default) rejects spans over 50k blocks with an error, mainnet.base.org caps
// at 10k. A single wide-range call therefore fails — and a swallowed failure
// renders the dashboard as "no activity" even though events exist on-chain.
// Every event scan below is anchored at the vault's deploy block and split
// into fixed-size chunks fetched in parallel.
//
// NOTE: the dashboard hooks (useVaultActivity / useVaultActivityWindow /
// useVaultRevenue) no longer scan from the browser at all — they consume the
// server-scanned /api/onchain-stats snapshot (see lib/onchain-scan.ts). This
// client-side machinery now serves only useHarvestEvents on the vault page.

/// Blocks per eth_getLogs request. base.publicnode.com rejects spans over
/// 50_000 blocks ("exceed maximum block range", measured 2026-06-12); 45k
/// leaves margin under that cap.
const LOG_CHUNK_BLOCKS = 45_000n;

/// Max chunk/timestamp requests in flight across ALL scans. The dashboard
/// fires every hook at once (6 event types × 2 activity hooks + the USDC
/// revenue scan + per-block timestamp lookups); unbounded fan-out trips
/// public-RPC throttling — measured against base.publicnode.com: ~50
/// concurrent getLogs intermittently times out even after viem's retries,
/// and one failed chunk would empty a whole feed again.
const RPC_SCAN_CONCURRENCY = 8;

let scanInFlight = 0;
const scanWaiters: Array<() => void> = [];

/// Tiny global semaphore wrapping every chunked-scan RPC call.
async function withScanSlot<T>(run: () => Promise<T>): Promise<T> {
  while (scanInFlight >= RPC_SCAN_CONCURRENCY) {
    await new Promise<void>((resolve) => scanWaiters.push(resolve));
  }
  scanInFlight++;
  try {
    return await run();
  } finally {
    scanInFlight--;
    scanWaiters.shift()?.();
  }
}

/// Run `fetchRange` over [max(lowerBound, VAULT_DEPLOY_BLOCK), latest] in
/// LOG_CHUNK_BLOCKS-sized slices (throttled by the global semaphore) and
/// concatenate the results. Chunks are issued and concatenated in ascending
/// block order, so the output ordering matches what a single wide
/// getContractEvents call would return (oldest→newest) — callers' reverse/sort
/// post-processing is unaffected.
async function scanChunked<T>(
  latest: bigint,
  lowerBound: bigint,
  fetchRange: (fromBlock: bigint, toBlock: bigint) => Promise<T[]>,
): Promise<T[]> {
  const from0 = lowerBound > VAULT_DEPLOY_BLOCK ? lowerBound : VAULT_DEPLOY_BLOCK;
  const jobs: Promise<T[]>[] = [];
  for (let from = from0; from <= latest; from += LOG_CHUNK_BLOCKS) {
    const to = from + LOG_CHUNK_BLOCKS - 1n <= latest ? from + LOG_CHUNK_BLOCKS - 1n : latest;
    const [chunkFrom, chunkTo] = [from, to];
    jobs.push(withScanSlot(() => fetchRange(chunkFrom, chunkTo)));
  }
  return (await Promise.all(jobs)).flat();
}

/// Top-level vault stats — TVL, total supply, controlled DIEM, current batch.
export function useVaultStats() {
  const enabled = VAULT_IS_CONFIGURED;
  const { data, isLoading, refetch } = useReadContracts({
    contracts: [
      { address: VAULT_ADDRESS, abi: vaultAbi, functionName: "totalAssets" },
      { address: VAULT_ADDRESS, abi: vaultAbi, functionName: "totalSupply" },
      { address: VAULT_ADDRESS, abi: vaultAbi, functionName: "totalStaked" },
      { address: VAULT_ADDRESS, abi: vaultAbi, functionName: "cooldownAmount" },
      { address: VAULT_ADDRESS, abi: vaultAbi, functionName: "drainedClaimable" },
      { address: VAULT_ADDRESS, abi: vaultAbi, functionName: "depositCap" },
      { address: VAULT_ADDRESS, abi: vaultAbi, functionName: "currentBatch" },
      { address: VAULT_ADDRESS, abi: vaultAbi, functionName: "minBatchOpenSecs" },
    ],
    query: { enabled, refetchInterval: 15_000 },
  });

  const [totalAssets, totalSupply, totalStaked, cooldownAmount, drainedClaimable, depositCap, currentBatch, minBatchOpenSecs] =
    data?.map((d) => d.result) ?? [];

  // Share rate: human-DIEM per human-vDIEM. With the OZ decimalsOffset of 6
  // (DIEM = 18 dec, vDIEM = 24 dec) the *human* ratio at fresh-vault start is
  // exactly 1.0 (1 vDIEM-displayed = 1 DIEM-displayed). Yield raises it; losses
  // would lower it.
  //
  //   humanRatio = (totalAssets / 10^18) / (totalSupply / 10^24)
  //              = totalAssets * 10^6 / totalSupply
  //
  // Use the OZ virtual-offset pattern (+1 asset, +10^6 supply) so the rate is
  // well-defined when totalSupply = 0. Scale by 10^18 inside the bigint
  // division to preserve precision, then divide back out as a Number.
  // No special-casing of totalSupply == 0: the virtual-offset formula is
  // truthful in every state. A genuinely empty vault (0 assets, 0 supply)
  // computes the canonical 1.0; an empty-supply vault with round-down dust
  // left staked (e.g. 1 orphaned wei after a 100% redemption) computes the
  // REAL doubled mint rate — which is what previewDeposit charges the next
  // depositor, so pinning the display to 1.0 here would contradict the
  // deposit preview shown inches away. Harmless economically (round-trip
  // value is preserved; see contracts/test/DiemVaultLiveDepositDuringWithdrawal.t.sol).
  let shareRate: number | undefined;
  if (typeof totalAssets === "bigint" && typeof totalSupply === "bigint") {
    const virtualSupply = totalSupply + 10n ** 6n;
    const virtualAssets = totalAssets + 1n;
    const num = virtualAssets * 10n ** 24n; // = virtualAssets * 10^6 * 10^18
    shareRate = Number(num / virtualSupply) / 1e18;
  }

  return {
    isLoading,
    refetch,
    totalAssets: totalAssets as bigint | undefined,
    totalSupply: totalSupply as bigint | undefined,
    totalStaked: totalStaked as bigint | undefined,
    cooldownAmount: cooldownAmount as bigint | undefined,
    drainedClaimable: drainedClaimable as bigint | undefined,
    depositCap: depositCap as bigint | undefined,
    currentBatch: currentBatch as number | undefined,
    minBatchOpenSecs: minBatchOpenSecs as bigint | undefined,
    shareRate,
  };
}

/// True when the connected account has contract code — a smart-contract wallet
/// (Safe, MetaMask Smart Account) or an EIP-7702-delegated EOA. Such wallets
/// often return NON-deterministic signatures for personal_sign, so the
/// keystore's sign-to-derive encryption scheme can't round-trip across visits:
/// a key persisted today would be undecryptable tomorrow. Callers should skip
/// the persist affordance for these wallets. `undefined` while loading (treat
/// as "unknown", not "EOA"). Counterfactual (not-yet-deployed) smart accounts
/// have no code and are indistinguishable from EOAs — accepted residual risk;
/// the unlock error copy covers that case.
export function useIsSmartAccount(address: `0x${string}` | undefined): boolean | undefined {
  const { data: bytecode, isFetched } = useBytecode({
    address,
    query: { enabled: !!address },
  });
  if (!address || !isFetched) return undefined;
  return !!bytecode && bytecode !== "0x";
}

/// User's wallet state — DIEM balance, vDIEM balance, allowance, position in DIEM.
export function useUserPosition() {
  const { address } = useAccount();
  const enabled = VAULT_IS_CONFIGURED && !!address;

  const { data, isLoading, refetch } = useReadContracts({
    contracts: [
      { address: DIEM_ADDRESS, abi: erc20Abi, functionName: "balanceOf", args: [address!] },
      { address: DIEM_ADDRESS, abi: erc20Abi, functionName: "allowance", args: [address!, VAULT_ADDRESS] },
      { address: VAULT_ADDRESS, abi: vaultAbi, functionName: "balanceOf", args: [address!] },
    ],
    query: { enabled, refetchInterval: 15_000 },
  });

  const [diemBalance, diemAllowance, vaultShares] = data?.map((d) => d.result) ?? [];

  return {
    address,
    isLoading,
    refetch,
    diemBalance: diemBalance as bigint | undefined,
    diemAllowance: diemAllowance as bigint | undefined,
    vaultShares: vaultShares as bigint | undefined,
  };
}

/// Preview how many shares a deposit of `assets` would mint (for UI display).
export function usePreviewDeposit(assets: bigint | undefined) {
  return useReadContract({
    address: VAULT_ADDRESS,
    abi: vaultAbi,
    functionName: "previewDeposit",
    args: assets !== undefined && assets > 0n ? [assets] : undefined,
    query: { enabled: VAULT_IS_CONFIGURED && assets !== undefined && assets > 0n },
  });
}

/// Preview how many assets a redeem of `shares` would reserve.
export function usePreviewRedeem(shares: bigint | undefined) {
  return useReadContract({
    address: VAULT_ADDRESS,
    abi: vaultAbi,
    functionName: "previewRedeem",
    args: shares !== undefined && shares > 0n ? [shares] : undefined,
    query: { enabled: VAULT_IS_CONFIGURED && shares !== undefined && shares > 0n },
  });
}

/// Convert any vDIEM shares amount to DIEM assets (for showing user's position value).
export function useConvertToAssets(shares: bigint | undefined) {
  return useReadContract({
    address: VAULT_ADDRESS,
    abi: vaultAbi,
    functionName: "convertToAssets",
    args: shares !== undefined && shares > 0n ? [shares] : undefined,
    query: { enabled: VAULT_IS_CONFIGURED && shares !== undefined && shares > 0n },
  });
}

export type UserBatch = {
  batchId: number;
  userAssets: bigint;
  totalAssets: bigint;
  openedAt: number;
  flushedAt: number;
  cooldownEnd: number;
  drained: boolean;
};

/// Scan batches [0, currentBatch] and return the ones where the connected user has a claim.
/// Capped at maxScan to avoid pathological RPC volume; raise if we ever exceed it.
export function useUserBatches(maxScan = 100) {
  const { address } = useAccount();
  const { currentBatch } = useVaultStats();

  const upTo = Math.min(currentBatch ?? 0, maxScan);
  const enabled = VAULT_IS_CONFIGURED && !!address && currentBatch !== undefined;

  const contracts = [] as Array<{
    address: typeof VAULT_ADDRESS;
    abi: typeof vaultAbi;
    functionName: "userBatchAssets" | "batches";
    args: readonly unknown[];
  }>;
  for (let i = 0; i <= upTo; i++) {
    contracts.push({
      address: VAULT_ADDRESS,
      abi: vaultAbi,
      functionName: "userBatchAssets",
      args: [address!, i],
    });
    contracts.push({
      address: VAULT_ADDRESS,
      abi: vaultAbi,
      functionName: "batches",
      args: [i],
    });
  }

  const { data, isLoading, refetch } = useReadContracts({
    contracts,
    query: { enabled, refetchInterval: 15_000 },
  });

  const batches: UserBatch[] = [];
  if (data) {
    for (let i = 0; i <= upTo; i++) {
      const userAssets = data[i * 2]?.result as bigint | undefined;
      const batchData = data[i * 2 + 1]?.result as
        | readonly [bigint, bigint, bigint, bigint, boolean]
        | undefined;
      if (userAssets && userAssets > 0n && batchData) {
        batches.push({
          batchId: i,
          userAssets,
          totalAssets: batchData[0],
          openedAt: Number(batchData[1]),
          flushedAt: Number(batchData[2]),
          cooldownEnd: Number(batchData[3]),
          drained: batchData[4],
        });
      }
    }
  }

  return { batches, isLoading, refetch };
}

/// Pull recent `Harvested` events from the vault, oldest→newest is reversed
/// to newest-first. Resolves block timestamps in parallel.
/// `limit` caps the most-recent slice retained (default 50, enough for both
/// the 30-day APY calc and the ~10-row history widget).
export function useHarvestEvents(limit = 50): {
  events: HarvestEvent[];
  isLoading: boolean;
} {
  const publicClient = usePublicClient();
  const [events, setEvents] = useState<HarvestEvent[]>([]);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    if (!VAULT_IS_CONFIGURED || !publicClient) {
      setIsLoading(false);
      return;
    }
    let cancelled = false;

    (async () => {
      try {
        const latest = await publicClient.getBlockNumber();
        // Base block time ≈ 2s, so 1.5M blocks ≈ 35 days — comfortably wider
        // than the 30-day APY window. Anchored at the vault deploy block and
        // fetched in chunks (public RPCs cap getLogs ranges).
        const lowerBound = latest > 1_500_000n ? latest - 1_500_000n : 0n;

        const logs = await scanChunked(latest, lowerBound, (fromBlock, toBlock) =>
          publicClient.getContractEvents({
            address: VAULT_ADDRESS,
            abi: vaultAbi,
            eventName: "Harvested",
            fromBlock,
            toBlock,
          }),
        );

        const ev: HarvestEvent[] = logs
          .map((l) => ({
            blockNumber: l.blockNumber,
            txHash: l.transactionHash,
            usdcIn: (l.args as { usdcIn: bigint }).usdcIn,
            diemOut: (l.args as { diemOut: bigint }).diemOut,
          }))
          .reverse()
          .slice(0, limit);

        await Promise.all(
          ev.map(async (e) => {
            const block = await withScanSlot(() => publicClient.getBlock({ blockNumber: e.blockNumber }));
            e.timestamp = Number(block.timestamp);
          }),
        );

        if (!cancelled) setEvents(ev);
      } catch (e) {
        console.error("harvest events load failed", e);
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [publicClient, limit]);

  return { events, isLoading };
}

// ─── Dashboard activity feed (server-scanned snapshot) ────────────────────
//
// /api/onchain-stats runs the full deploy-block→tip event scan server-side
// (retries + RPC fallback, CDN-cached ~60s — see lib/onchain-scan.ts) and
// returns every decoded row with timestamps resolved. The three dashboard
// hooks below share ONE fetch of that snapshot per page load via this
// module-level cache; rendering them together must not triple-hit the route.

const ONCHAIN_STATS_URL = "/api/onchain-stats";
/// How often mounted dashboard hooks re-pull the snapshot.
const ONCHAIN_STATS_REFRESH_MS = 60_000;
/// Module-cache freshness. Slightly under the refresh interval so each timer
/// tick actually refetches instead of being served the about-to-expire entry.
const ONCHAIN_STATS_TTL_MS = 55_000;

let snapshotCache: { at: number; snap: OnchainSnapshot } | null = null;
let snapshotInFlight: Promise<OnchainSnapshot> | null = null;

/// Fetch + parse the snapshot, deduping concurrent callers and caching the
/// result. Failures are NOT cached — the next caller retries. The route is
/// all-or-nothing (503 instead of partial data), so a resolved snapshot is
/// always complete: empty arrays mean "no events", never "scan broke".
async function getOnchainSnapshot(): Promise<OnchainSnapshot> {
  if (snapshotCache && Date.now() - snapshotCache.at < ONCHAIN_STATS_TTL_MS) {
    return snapshotCache.snap;
  }
  if (snapshotInFlight) return snapshotInFlight;
  snapshotInFlight = (async () => {
    try {
      const res = await fetch(ONCHAIN_STATS_URL);
      if (!res.ok) throw new Error(`onchain-stats fetch failed: ${res.status}`);
      const snap = parseOnchainStats(await res.json());
      snapshotCache = { at: Date.now(), snap };
      return snap;
    } finally {
      snapshotInFlight = null;
    }
  })();
  return snapshotInFlight;
}

/// Subscribe a component to the shared snapshot: serves the module cache
/// immediately when warm, refreshes every ONCHAIN_STATS_REFRESH_MS while
/// mounted. `isLoading` mirrors the old client-scan hooks' contract — true
/// only until the FIRST attempt settles (success or failure); a failed load
/// leaves empty arrays, exactly like the old scan's catch path.
function useOnchainSnapshot(): { snapshot: OnchainSnapshot | null; isLoading: boolean } {
  const [snapshot, setSnapshot] = useState<OnchainSnapshot | null>(() => snapshotCache?.snap ?? null);
  const [isLoading, setIsLoading] = useState<boolean>(() => snapshotCache === null);

  useEffect(() => {
    if (!VAULT_IS_CONFIGURED) {
      setIsLoading(false);
      return;
    }
    let cancelled = false;

    const load = async () => {
      try {
        const snap = await getOnchainSnapshot();
        if (!cancelled) setSnapshot(snap);
      } catch (e) {
        console.error("onchain stats load failed", e);
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    };

    load();
    const timer = setInterval(load, ONCHAIN_STATS_REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  return { snapshot, isLoading };
}

export type VaultActivity = {
  isLoading: boolean;
  harvests: HarvestEvent[];
  deposits: DepositEvent[];
  redeemRequests: RedeemRequestEvent[];
  lifecycle: BatchLifecycleEvent[];
  /// Reconstructed TVL-over-time series (DIEM), oldest→newest. Built from the
  /// value-moving events rather than a per-block on-chain read, so it is an
  /// approximation: inflows = deposits + harvested DIEM, outflows = claimed.
  tvlSeries: TvlPoint[];
  lastHarvestTimestamp?: number;
};

/// One-shot loader for the dashboard. The heavy lifting — scanning every vault
/// event type from the deploy block to the chain tip plus block timestamps —
/// happens server-side in /api/onchain-stats; this hook consumes the shared
/// snapshot and derives the activity feed + approximate TVL timeline.
/// Read-only; no wallet needed.
export function useVaultActivity(): VaultActivity {
  const { snapshot, isLoading } = useOnchainSnapshot();

  return useMemo(() => {
    if (!snapshot) {
      return {
        isLoading,
        harvests: [],
        deposits: [],
        redeemRequests: [],
        lifecycle: [],
        tvlSeries: [],
      };
    }
    const { harvests, deposits, redeemRequests, lifecycle } = snapshot;
    return {
      isLoading,
      harvests,
      deposits,
      redeemRequests,
      lifecycle,
      tvlSeries: buildTvlSeries(deposits, harvests, lifecycle),
      lastHarvestTimestamp: harvests[0]?.timestamp,
    };
  }, [snapshot, isLoading]);
}

// ─── Time-windowed vault activity ────────────────────────────────────────────

export type TimeWindow = "24h" | "7d" | "30d" | "all";

/// Block counts for each time window (Base block time ≈ 2 s). Kept because
/// `windowBlocks` is part of this hook's public return shape; the filtering
/// itself is wall-clock-based now (WINDOW_SECONDS below) since the snapshot
/// rows carry real timestamps. The "all" entry is nominal.
const WINDOW_BLOCKS: Record<TimeWindow, bigint> = {
  "24h": 43_200n,
  "7d": 302_400n,
  "30d": 1_296_000n,
  "all": 2_000_000n,
};

/// Trailing wall-clock seconds per window; null = the vault's whole life.
/// These are the times WINDOW_BLOCKS was derived from (blocks × 2s).
const WINDOW_SECONDS: Record<TimeWindow, number | null> = {
  "24h": 86_400,
  "7d": 604_800,
  "30d": 2_592_000,
  "all": null,
};

export type VaultActivityWindow = VaultActivity & {
  windowBlocks: bigint;
};

/// Same as `useVaultActivity` but scoped to a caller-specified time window.
/// The stats hook at the top of the dashboard still uses `useVaultActivity`
/// (whole-life view); this hook drives the TVL chart window selector. Shares
/// the same /api/onchain-stats snapshot (no extra fetch) and filters rows by
/// timestamp client-side — the snapshot covers the vault's whole life, so
/// every window is a subset of it. TVL is rebuilt from the filtered movements,
/// anchored at zero within the window, exactly as the old block-windowed scan
/// behaved.
export function useVaultActivityWindow(window: TimeWindow): VaultActivityWindow {
  const { snapshot, isLoading } = useOnchainSnapshot();

  return useMemo(() => {
    const windowBlocks = WINDOW_BLOCKS[window];
    if (!snapshot) {
      return {
        isLoading,
        harvests: [],
        deposits: [],
        redeemRequests: [],
        lifecycle: [],
        tvlSeries: [],
        windowBlocks,
      };
    }

    const secs = WINDOW_SECONDS[window];
    const cutoff = secs === null ? 0 : Math.floor(Date.now() / 1000) - secs;
    const inWindow = <T extends { timestamp?: number }>(rows: T[]): T[] =>
      cutoff === 0 ? rows : rows.filter((r) => r.timestamp !== undefined && r.timestamp >= cutoff);

    const harvests = inWindow(snapshot.harvests);
    const deposits = inWindow(snapshot.deposits);
    const redeemRequests = inWindow(snapshot.redeemRequests);
    const lifecycle = inWindow(snapshot.lifecycle);

    return {
      isLoading,
      harvests,
      deposits,
      redeemRequests,
      lifecycle,
      tvlSeries: buildTvlSeries(deposits, harvests, lifecycle),
      lastHarvestTimestamp: harvests[0]?.timestamp,
      windowBlocks,
    };
  }, [snapshot, isLoading, window]);
}

// ─── Vault revenue: USDC inflows + unharvested balance ─────────────────────────

export type VaultRevenue = {
  /// True while the inflow event scan is in flight.
  isLoading: boolean;
  /// USDC payouts into the vault over the scanned window, newest-first.
  inflows: UsdcInflow[];
  /// Sum of all payouts in the scanned window (USDC base units). Gross
  /// inference revenue received — it does NOT net out what has since been
  /// harvested (swapped to DIEM); `unharvestedUsdc` is the residual still
  /// sitting in the vault.
  cumulativeUsdc: bigint;
  /// Live USDC balance held by the vault right now — proceeds received but not
  /// yet harvested into DIEM. `undefined` while loading.
  unharvestedUsdc: bigint | undefined;
  /// True while the balance read is in flight.
  balanceLoading: boolean;
};

/// Dashboard revenue feed. USDC `Transfer` events into the vault (the
/// inference-sale payouts) come from the shared /api/onchain-stats snapshot —
/// whole vault life, scanned server-side; the vault's current USDC balance
/// (unharvested proceeds) stays a live chain read: it's a single balanceOf
/// (the one dashboard stat that never broke) and 30s fresh beats the 60s
/// snapshot cadence. Read-only; no wallet needed.
export function useVaultRevenue(): VaultRevenue {
  const { snapshot, isLoading } = useOnchainSnapshot();

  // Live unharvested USDC balance. Same refetch cadence as the other live reads.
  const { data: balance, isLoading: balanceLoading } = useReadContract({
    address: USDC_ADDRESS,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [VAULT_ADDRESS],
    query: { enabled: VAULT_IS_CONFIGURED, refetchInterval: 30_000 },
  });

  return useMemo(() => {
    const inflows = snapshot?.inflows ?? [];
    return {
      isLoading,
      inflows,
      cumulativeUsdc: inflows.reduce((sum, i) => sum + i.value, 0n),
      unharvestedUsdc: balance as bigint | undefined,
      balanceLoading,
    };
  }, [snapshot, isLoading, balance, balanceLoading]);
}

/// Live DIEM/USD spot price, read from the SlipStream USDC/DIEM pool on Base.
/// Cosmetic-only: drives the "≈ $X" labels in the UI. We don't use this for
/// any swap or accounting math — for that we trust pool quoters at execution time.
///
/// Math: pool has token0=USDC (6dp), token1=DIEM (18dp). Uniswap v3's spot
/// price (token1/token0, raw units) is (sqrtPriceX96 / 2^96)^2. To invert
/// (USDC per DIEM) and rebase decimals (USDC has 6dp, DIEM has 18dp):
///   usdPerDiem = (2^192 * 10^12) / sqrtPriceX96^2
/// We multiply by an extra 10^6 inside the bigint division to keep 6
/// decimals of precision, then divide back out in JS-number space.
export function useDiemUsdPrice(): { price: number | undefined; isLoading: boolean } {
  const { data, isLoading } = useReadContract({
    address: USDC_DIEM_POOL,
    abi: slipStreamPoolAbi,
    functionName: "slot0",
    query: { refetchInterval: 60_000 },
  });

  let price: number | undefined;
  if (data) {
    const sqrtP = (data as readonly [bigint, ...unknown[]])[0];
    if (typeof sqrtP === "bigint" && sqrtP > 0n) {
      const numerator = 2n ** 192n * 10n ** 12n;
      const denominator = sqrtP * sqrtP;
      // Shift 6 extra dp into the integer, then back out in float-space.
      const usdcPerDiem_microUSDC = (numerator * 10n ** 6n) / denominator;
      const candidate = Number(usdcPerDiem_microUSDC) / 1e6;
      if (Number.isFinite(candidate) && candidate > 0) price = candidate;
    }
  }

  return { price, isLoading };
}

// ─── HYBRID inference: depositor account + vDIEM share ─────────────────────────

export type CacheAccountState = {
  account: AccountResponse | undefined;
  isLoading: boolean;
  error: string | undefined;
  refresh: () => void;
};

/// Poll the proxy's `GET /v1/account` with the depositor's bearer key.
///
/// Self-contained polling hook (the repo has no SWR dependency): fetches on key
/// change and every 30s thereafter, cancels in-flight requests on unmount, and
/// exposes a manual `refresh`. Passing a null key (no key issued / locked) keeps
/// it idle.
export function useCacheAccount(apiKey: string | null): CacheAccountState {
  const [account, setAccount] = useState<AccountResponse | undefined>(undefined);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [nonce, setNonce] = useState(0);

  const refresh = useCallback(() => setNonce((n) => n + 1), []);

  useEffect(() => {
    if (!apiKey) {
      setAccount(undefined);
      setError(undefined);
      setIsLoading(false);
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | undefined;

    const load = async () => {
      setIsLoading(true);
      try {
        const data = await fetchAccount(apiKey);
        if (!cancelled) {
          setAccount(data);
          setError(undefined);
        }
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    };

    load();
    timer = setInterval(load, 30_000);

    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
    };
  }, [apiKey, nonce]);

  return { account, isLoading, error, refresh };
}

export type VDiemShare = {
  balance: bigint | undefined;
  totalSupply: bigint | undefined;
  /// Share as a fraction in [0, 1], or undefined while loading.
  fraction: number | undefined;
  /// Share as a percentage (0..100), or undefined while loading.
  pct: number | undefined;
  isLoading: boolean;
};

/// Read the connected depositor's vDIEM balance + total supply from chain and
/// compute their proportional share. Mirrors the proxy's quota share math
/// (balance / totalSupply), so the on-page "Share %" agrees with what the
/// backend meters against. BigInt-precise; degenerate inputs → 0.
export function useVDiemShare(address: `0x${string}` | undefined): VDiemShare {
  const enabled = VAULT_IS_CONFIGURED && !!address;
  const { data, isLoading } = useReadContracts({
    contracts: [
      { address: VAULT_ADDRESS, abi: vaultAbi, functionName: "balanceOf", args: [address!] },
      { address: VAULT_ADDRESS, abi: vaultAbi, functionName: "totalSupply" },
    ],
    query: { enabled, refetchInterval: 30_000 },
  });

  const balance = data?.[0]?.result as bigint | undefined;
  const totalSupply = data?.[1]?.result as bigint | undefined;

  let fraction: number | undefined;
  let pct: number | undefined;
  if (typeof balance === "bigint" && typeof totalSupply === "bigint") {
    if (totalSupply <= 0n || balance <= 0n) {
      fraction = 0;
      pct = 0;
    } else {
      const b = balance > totalSupply ? totalSupply : balance;
      // ppm precision before the float divide, matching proxy sharePct().
      const ppm = Number((b * 1_000_000n) / totalSupply);
      fraction = ppm / 1_000_000;
      pct = ppm / 10_000;
    }
  }

  return { balance, totalSupply, fraction, pct, isLoading };
}
