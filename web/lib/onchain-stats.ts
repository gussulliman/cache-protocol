// Shared contract for the /api/onchain-stats route: payload types, the pure
// log→row decode helpers the server uses to build it, and the string→bigint
// parser the dashboard hooks use to consume it.
//
// This module is deliberately dependency-light (viem + ./abi only) so it can be
// imported from both the client bundle (lib/hooks.ts) and the Node route
// handler without dragging wagmi/RainbowKit into the server bundle.

import { parseEventLogs, type Log } from "viem";
import { vaultAbi } from "./abi";

// ─── Scan constants ───────────────────────────────────────────────────────────

/// DiemVault deploy block on Base. The vault's first-ever logs are in this
/// block (verified on-chain: zero logs before it). Never scan earlier —
/// nothing the dashboard cares about can predate the vault.
export const VAULT_DEPLOY_BLOCK = 46_465_429n;

/// Deployed DiemVault on Base mainnet. The server-side scan falls back to this
/// when NEXT_PUBLIC_VAULT_ADDRESS is unset (the client reads the env via
/// lib/wagmi.ts — keep the two in sync if the vault is ever redeployed; the
/// deploy block above is THIS vault's).
export const CANONICAL_VAULT_ADDRESS =
  "0xa5A9E6D38Ff4b20e99f80039eD637EE1CC521cd2" as const;

/// Native USDC on Base. Mirrors USDC_ADDRESS in lib/wagmi.ts (duplicated here
/// so the server route doesn't have to import the wagmi/RainbowKit config).
export const USDC_ADDRESS = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as const;

// ─── Decoded event rows (bigint form — what the hooks return) ────────────────

export type HarvestEvent = {
  blockNumber: bigint;
  txHash: `0x${string}`;
  usdcIn: bigint;
  diemOut: bigint;
  timestamp?: number;
};

export type DepositEvent = {
  blockNumber: bigint;
  txHash: `0x${string}`;
  sender: `0x${string}`;
  owner: `0x${string}`;
  assets: bigint;
  shares: bigint;
  timestamp?: number;
};

export type RedeemRequestEvent = {
  blockNumber: bigint;
  txHash: `0x${string}`;
  user: `0x${string}`;
  batchId: number;
  shares: bigint;
  assets: bigint;
  timestamp?: number;
};

export type BatchLifecycleEvent = {
  blockNumber: bigint;
  txHash: `0x${string}`;
  kind: "flushed" | "drained" | "claimed";
  batchId: number;
  /// `assets` for claimed/drained, batch totalAssets for flushed.
  amount: bigint;
  user?: `0x${string}`;
  timestamp?: number;
};

/// One USDC payout into the vault — an inference-sale settlement. Read from the
/// ERC-20 `Transfer` event on USDC with `to == vault`.
export type UsdcInflow = {
  blockNumber: bigint;
  txHash: `0x${string}`;
  /// Who sent the USDC (the marketplace / settlement address).
  from: `0x${string}`;
  /// Amount in USDC base units (6 decimals).
  value: bigint;
  timestamp?: number;
};

export type TvlPoint = { timestamp: number; tvl: bigint };

// ─── Wire format (bigints as decimal strings; timestamps always present) ─────

export type SerializedHarvest = {
  blockNumber: string;
  txHash: `0x${string}`;
  usdcIn: string;
  diemOut: string;
  timestamp: number;
};

export type SerializedDeposit = {
  blockNumber: string;
  txHash: `0x${string}`;
  sender: `0x${string}`;
  owner: `0x${string}`;
  assets: string;
  shares: string;
  timestamp: number;
};

export type SerializedRedeemRequest = {
  blockNumber: string;
  txHash: `0x${string}`;
  user: `0x${string}`;
  batchId: number;
  shares: string;
  assets: string;
  timestamp: number;
};

export type SerializedLifecycle = {
  blockNumber: string;
  txHash: `0x${string}`;
  kind: "flushed" | "drained" | "claimed";
  batchId: number;
  amount: string;
  user?: `0x${string}`;
  timestamp: number;
};

export type SerializedInflow = {
  blockNumber: string;
  txHash: `0x${string}`;
  from: `0x${string}`;
  value: string;
  timestamp: number;
};

/// Diagnostics the route attaches so a flaky scan is visible from the response
/// itself (and from `curl` during ops checks). Ignored by the hooks.
export type ScanMeta = {
  spanBlocks: number;
  chunkCount: number;
  /// Failed attempts that were retried or failed over (0 on a clean scan).
  retries: number;
  /// Every endpoint that served at least one successful call this scan.
  endpointsUsed: string[];
  durationMs: number;
};

/// The complete /api/onchain-stats response body: every decoded row since the
/// vault deploy block, newest-first, with block timestamps resolved. A response
/// is all-or-nothing — the route 503s rather than returning partial data, so
/// consumers can treat empty arrays as "genuinely no events", never "scan broke".
export type OnchainStatsPayload = {
  latestBlock: string;
  /// Unix seconds when the scan completed.
  generatedAt: number;
  harvests: SerializedHarvest[];
  deposits: SerializedDeposit[];
  redeemRequests: SerializedRedeemRequest[];
  lifecycle: SerializedLifecycle[];
  inflows: SerializedInflow[];
  meta?: ScanMeta;
};

/// Client-side view of the payload with bigints restored.
export type OnchainSnapshot = {
  latestBlock: bigint;
  generatedAt: number;
  harvests: HarvestEvent[];
  deposits: DepositEvent[];
  redeemRequests: RedeemRequestEvent[];
  lifecycle: BatchLifecycleEvent[];
  inflows: UsdcInflow[];
};

// ─── Server-side decode: raw logs → serialized rows ──────────────────────────

/// Minimal slice of a viem log the decode path needs. The scan fetches logs
/// with a plain eth_getLogs (no event filter) so this is what every entry has.
export type RawLog = {
  topics: readonly `0x${string}`[];
  data: `0x${string}`;
  blockNumber: bigint;
  transactionHash: `0x${string}`;
};

export type VaultEventName =
  | "Harvested"
  | "Deposit"
  | "RedeemRequested"
  | "BatchFlushed"
  | "BatchDrained"
  | "RedeemClaimed";

export type ParsedVaultLog = {
  eventName: VaultEventName;
  args: unknown;
  blockNumber: bigint;
  transactionHash: `0x${string}`;
};

/// Decode every vault log against the 6 events the dashboard renders. The raw
/// scan returns ALL logs the vault emitted — including the vDIEM share-token
/// Transfer/Approval events, which aren't in `vaultAbi` — so logs that don't
/// match any ABI event are silently skipped (that's parseEventLogs' contract).
export function parseVaultEventLogs(logs: RawLog[]): ParsedVaultLog[] {
  const parsed = parseEventLogs({ abi: vaultAbi, logs: logs as unknown as Log[] });
  return parsed.map((l) => ({
    eventName: l.eventName as VaultEventName,
    args: l.args as unknown,
    blockNumber: l.blockNumber as bigint,
    transactionHash: l.transactionHash as `0x${string}`,
  }));
}

/// Newest-first, mirroring the sort the dashboard hooks have always applied.
function byBlockDesc<T extends { blockNumber: string }>(a: T, b: T): number {
  return Number(BigInt(b.blockNumber) - BigInt(a.blockNumber));
}

/// Build the four vault-event row arrays from parsed logs. `ts` must return the
/// timestamp for every block a log lives in — the scan guarantees this by
/// resolving all timestamps up front and failing the whole response otherwise.
export function buildVaultRows(
  logs: ParsedVaultLog[],
  ts: (blockNumber: bigint) => number,
): {
  harvests: SerializedHarvest[];
  deposits: SerializedDeposit[];
  redeemRequests: SerializedRedeemRequest[];
  lifecycle: SerializedLifecycle[];
} {
  const harvests: SerializedHarvest[] = [];
  const deposits: SerializedDeposit[] = [];
  const redeemRequests: SerializedRedeemRequest[] = [];
  const lifecycle: SerializedLifecycle[] = [];

  for (const l of logs) {
    const common = {
      blockNumber: l.blockNumber.toString(),
      txHash: l.transactionHash,
      timestamp: ts(l.blockNumber),
    };
    switch (l.eventName) {
      case "Harvested": {
        const a = l.args as { usdcIn: bigint; diemOut: bigint };
        harvests.push({ ...common, usdcIn: a.usdcIn.toString(), diemOut: a.diemOut.toString() });
        break;
      }
      case "Deposit": {
        const a = l.args as {
          sender: `0x${string}`;
          owner: `0x${string}`;
          assets: bigint;
          shares: bigint;
        };
        deposits.push({
          ...common,
          sender: a.sender,
          owner: a.owner,
          assets: a.assets.toString(),
          shares: a.shares.toString(),
        });
        break;
      }
      case "RedeemRequested": {
        const a = l.args as { user: `0x${string}`; batchId: number; shares: bigint; assets: bigint };
        redeemRequests.push({
          ...common,
          user: a.user,
          batchId: Number(a.batchId),
          shares: a.shares.toString(),
          assets: a.assets.toString(),
        });
        break;
      }
      case "BatchFlushed": {
        const a = l.args as { batchId: number; totalAssets: bigint };
        lifecycle.push({
          ...common,
          kind: "flushed",
          batchId: Number(a.batchId),
          amount: a.totalAssets.toString(),
        });
        break;
      }
      case "BatchDrained": {
        const a = l.args as { batchId: number; totalAssets: bigint };
        lifecycle.push({
          ...common,
          kind: "drained",
          batchId: Number(a.batchId),
          amount: a.totalAssets.toString(),
        });
        break;
      }
      case "RedeemClaimed": {
        const a = l.args as { user: `0x${string}`; batchId: number; assets: bigint };
        lifecycle.push({
          ...common,
          kind: "claimed",
          batchId: Number(a.batchId),
          amount: a.assets.toString(),
          user: a.user,
        });
        break;
      }
    }
  }

  harvests.sort(byBlockDesc);
  deposits.sort(byBlockDesc);
  redeemRequests.sort(byBlockDesc);
  lifecycle.sort(byBlockDesc);
  return { harvests, deposits, redeemRequests, lifecycle };
}

/// A USDC Transfer log as viem returns it when queried with the event filter —
/// args already decoded.
export type DecodedTransferLog = {
  blockNumber: bigint;
  transactionHash: `0x${string}`;
  args: { from: `0x${string}`; to: `0x${string}`; value: bigint };
};

export function buildInflowRows(
  logs: DecodedTransferLog[],
  ts: (blockNumber: bigint) => number,
): SerializedInflow[] {
  return logs
    .map((l) => ({
      blockNumber: l.blockNumber.toString(),
      txHash: l.transactionHash,
      from: l.args.from,
      value: l.args.value.toString(),
      timestamp: ts(l.blockNumber),
    }))
    .sort(byBlockDesc);
}

// ─── Client-side parse: payload → bigint rows ─────────────────────────────────

/// Restore the wire payload to the exact row shapes the dashboard hooks have
/// always returned (decimal strings → bigint). Order is preserved (the route
/// emits newest-first).
export function parseOnchainStats(payload: OnchainStatsPayload): OnchainSnapshot {
  return {
    latestBlock: BigInt(payload.latestBlock),
    generatedAt: payload.generatedAt,
    harvests: (payload.harvests ?? []).map((h) => ({
      blockNumber: BigInt(h.blockNumber),
      txHash: h.txHash,
      usdcIn: BigInt(h.usdcIn),
      diemOut: BigInt(h.diemOut),
      timestamp: h.timestamp,
    })),
    deposits: (payload.deposits ?? []).map((d) => ({
      blockNumber: BigInt(d.blockNumber),
      txHash: d.txHash,
      sender: d.sender,
      owner: d.owner,
      assets: BigInt(d.assets),
      shares: BigInt(d.shares),
      timestamp: d.timestamp,
    })),
    redeemRequests: (payload.redeemRequests ?? []).map((r) => ({
      blockNumber: BigInt(r.blockNumber),
      txHash: r.txHash,
      user: r.user,
      batchId: r.batchId,
      shares: BigInt(r.shares),
      assets: BigInt(r.assets),
      timestamp: r.timestamp,
    })),
    lifecycle: (payload.lifecycle ?? []).map((e) => ({
      blockNumber: BigInt(e.blockNumber),
      txHash: e.txHash,
      kind: e.kind,
      batchId: e.batchId,
      amount: BigInt(e.amount),
      user: e.user,
      timestamp: e.timestamp,
    })),
    inflows: (payload.inflows ?? []).map((i) => ({
      blockNumber: BigInt(i.blockNumber),
      txHash: i.txHash,
      from: i.from,
      value: BigInt(i.value),
      timestamp: i.timestamp,
    })),
  };
}

// ─── TVL reconstruction (shared by both activity hooks) ───────────────────────

/// Reconstruct an approximate TVL timeline from the value-moving events,
/// oldest→newest: deposits and harvested DIEM add to assets; claimed
/// redemptions remove the assets that leave the vault. (Pending requests don't
/// move TVL until claimed.) Anchored at zero; clamped against approximation
/// drift. This is the exact logic the dashboard hooks ran client-side before
/// the scan moved server-side.
export function buildTvlSeries(
  deposits: DepositEvent[],
  harvests: HarvestEvent[],
  lifecycle: BatchLifecycleEvent[],
): TvlPoint[] {
  type Mov = { ts: number; block: bigint; delta: bigint };
  const movements: Mov[] = [];
  for (const d of deposits)
    if (d.timestamp !== undefined) movements.push({ ts: d.timestamp, block: d.blockNumber, delta: d.assets });
  for (const h of harvests)
    if (h.timestamp !== undefined) movements.push({ ts: h.timestamp, block: h.blockNumber, delta: h.diemOut });
  for (const e of lifecycle)
    if (e.kind === "claimed" && e.timestamp !== undefined)
      movements.push({ ts: e.timestamp, block: e.blockNumber, delta: -e.amount });
  movements.sort((a, b) => Number(a.block - b.block));

  let running = 0n;
  const tvlSeries: TvlPoint[] = [];
  for (const m of movements) {
    running += m.delta;
    if (running < 0n) running = 0n; // guard against approximation drift
    tvlSeries.push({ timestamp: m.ts, tvl: running });
  }
  return tvlSeries;
}
