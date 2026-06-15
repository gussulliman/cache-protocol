import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { encodeAbiParameters, encodeEventTopics, getAddress, parseAbiItem } from "viem";
import { vaultAbi } from "@/lib/abi";
import {
  buildInflowRows,
  buildTvlSeries,
  buildVaultRows,
  parseOnchainStats,
  parseVaultEventLogs,
  VAULT_DEPLOY_BLOCK,
  type DecodedTransferLog,
  type OnchainStatsPayload,
  type RawLog,
  type VaultEventName,
} from "@/lib/onchain-stats";
import {
  scanOnchainStats,
  splitRange,
  type RpcEndpoint,
  type ScanRpcClient,
} from "@/lib/onchain-scan";

/// Tests for the server-side on-chain scan that feeds /api/onchain-stats and
/// the dashboard hooks that consume it. Pins the three things that must never
/// silently regress:
///   1. decode + serialize round-trip — real ABI-encoded logs in, the exact
///      bigint row shapes the dashboard has always rendered out;
///   2. the scan engine's retry/fallback contract — sub-chunking for capped
///      endpoints, all-or-nothing failure (a dead chunk rejects the scan
///      instead of returning partial data that renders as "no activity");
///   3. the rewired hooks — one shared fetch for all three dashboard hooks,
///      and time-window filtering done client-side from the full snapshot.

// ─── helpers: ABI-encode vault logs like the chain would ─────────────────────

const TX = (n: number): `0x${string}` =>
  `0x${n.toString(16).padStart(64, "0")}` as `0x${string}`;

/// Checksummed (EIP-55) so expectations match what viem's decoder emits.
const ADDR = (n: number): `0x${string}` => getAddress(`0x${n.toString(16).padStart(40, "0")}`);

/// Build a raw log for a vault event: topics from the indexed args, data from
/// the non-indexed args — exactly what eth_getLogs would return.
function vaultLog(
  eventName: VaultEventName,
  args: Record<string, unknown>,
  blockNumber: bigint,
  txHash: `0x${string}`,
): RawLog {
  const topics = encodeEventTopics({
    abi: vaultAbi,
    eventName,
    args,
  } as unknown as Parameters<typeof encodeEventTopics>[0]) as unknown as RawLog["topics"];
  const ev = vaultAbi.find((i) => i.type === "event" && i.name === eventName) as unknown as {
    inputs: readonly { indexed?: boolean; type: string; name: string }[];
  };
  const nonIndexed = ev.inputs.filter((i) => !i.indexed);
  const data = encodeAbiParameters(
    nonIndexed,
    nonIndexed.map((i) => args[i.name]),
  );
  return { topics, data, blockNumber, transactionHash: txHash };
}

/// A log the vault emits that is NOT one of the six dashboard events (the
/// share token's own ERC-20 Transfer fires on every deposit mint). The decode
/// path must skip it, not crash or mis-file it.
function shareTransferLog(blockNumber: bigint, txHash: `0x${string}`): RawLog {
  const transferEvent = parseAbiItem(
    "event Transfer(address indexed from, address indexed to, uint256 value)",
  );
  const topics = encodeEventTopics({
    abi: [transferEvent],
    eventName: "Transfer",
    args: { from: ADDR(0), to: ADDR(7) },
  } as unknown as Parameters<typeof encodeEventTopics>[0]) as unknown as RawLog["topics"];
  const data = encodeAbiParameters([{ type: "uint256" }], [42n]);
  return { topics, data, blockNumber, transactionHash: txHash };
}

// ─── decode + serialize round-trip ────────────────────────────────────────────

describe("vault log decode → wire payload → parse round-trip", () => {
  it("decodes all six event types from ABI-encoded logs, skips foreign logs, and round-trips bigints", () => {
    const D = VAULT_DEPLOY_BLOCK;
    const alice = ADDR(0xa11ce);
    const bob = ADDR(0xb0b);

    const raw: RawLog[] = [
      vaultLog("Deposit", { sender: alice, owner: alice, assets: 100n * 10n ** 18n, shares: 100n * 10n ** 24n }, D + 1n, TX(1)),
      shareTransferLog(D + 1n, TX(1)), // must be skipped
      vaultLog("Harvested", { usdcIn: 5_000_000n, diemOut: 7n * 10n ** 18n }, D + 5n, TX(2)),
      vaultLog("RedeemRequested", { user: bob, batchId: 3, shares: 10n * 10n ** 24n, assets: 10n * 10n ** 18n }, D + 7n, TX(3)),
      vaultLog("BatchFlushed", { batchId: 3, totalAssets: 10n * 10n ** 18n, cooldownEnd: 1_750_000_000n }, D + 8n, TX(4)),
      vaultLog("BatchDrained", { batchId: 3, totalAssets: 10n * 10n ** 18n }, D + 9n, TX(5)),
      vaultLog("RedeemClaimed", { user: bob, batchId: 3, assets: 10n * 10n ** 18n }, D + 10n, TX(6)),
    ];

    const ts = (bn: bigint) => 1_760_000_000 + Number(bn - D);
    const rows = buildVaultRows(parseVaultEventLogs(raw), ts);

    expect(rows.harvests).toHaveLength(1);
    expect(rows.deposits).toHaveLength(1);
    expect(rows.redeemRequests).toHaveLength(1);
    expect(rows.lifecycle).toHaveLength(3);
    // Newest-first within each feed.
    expect(rows.lifecycle.map((l) => l.kind)).toEqual(["claimed", "drained", "flushed"]);

    const inflows = buildInflowRows(
      [
        { blockNumber: D + 2n, transactionHash: TX(7), args: { from: bob, to: alice, value: 1_230_000n } },
        { blockNumber: D + 4n, transactionHash: TX(8), args: { from: bob, to: alice, value: 4_560_000n } },
      ],
      ts,
    );
    expect(inflows.map((i) => i.value)).toEqual(["4560000", "1230000"]); // newest first

    // Serialize exactly as the route does, then parse exactly as the hooks do.
    const payload: OnchainStatsPayload = {
      latestBlock: (D + 10n).toString(),
      generatedAt: 1_760_000_100,
      ...rows,
      inflows,
    };
    const snap = parseOnchainStats(JSON.parse(JSON.stringify(payload)) as OnchainStatsPayload);

    expect(snap.latestBlock).toBe(D + 10n);
    expect(snap.harvests[0]).toEqual({
      blockNumber: D + 5n,
      txHash: TX(2),
      usdcIn: 5_000_000n,
      diemOut: 7n * 10n ** 18n,
      timestamp: ts(D + 5n),
    });
    expect(snap.deposits[0]).toEqual({
      blockNumber: D + 1n,
      txHash: TX(1),
      sender: alice,
      owner: alice,
      assets: 100n * 10n ** 18n,
      shares: 100n * 10n ** 24n,
      timestamp: ts(D + 1n),
    });
    expect(snap.redeemRequests[0]).toEqual({
      blockNumber: D + 7n,
      txHash: TX(3),
      user: bob,
      batchId: 3,
      shares: 10n * 10n ** 24n,
      assets: 10n * 10n ** 18n,
      timestamp: ts(D + 7n),
    });
    expect(snap.lifecycle[0]).toEqual({
      blockNumber: D + 10n,
      txHash: TX(6),
      kind: "claimed",
      batchId: 3,
      amount: 10n * 10n ** 18n,
      user: bob,
      timestamp: ts(D + 10n),
    });
    // Flushed rows carry no user — JSON round-trip must not invent one.
    expect(snap.lifecycle[2].user).toBeUndefined();
    expect(snap.inflows[0].value).toBe(4_560_000n);
  });

  it("buildTvlSeries adds deposits + harvests, subtracts claims, clamps at zero", () => {
    const mk = (bn: bigint, ts: number) => ({ blockNumber: bn, txHash: TX(9), timestamp: ts });
    const series = buildTvlSeries(
      [{ ...mk(10n, 100), sender: ADDR(1), owner: ADDR(1), assets: 50n, shares: 50n }],
      [{ ...mk(20n, 200), usdcIn: 1n, diemOut: 5n }],
      [
        { ...mk(30n, 300), kind: "claimed", batchId: 0, amount: 60n, user: ADDR(1) },
        { ...mk(5n, 50), kind: "flushed", batchId: 0, amount: 999n }, // non-claim: ignored
      ],
    );
    expect(series).toEqual([
      { timestamp: 100, tvl: 50n },
      { timestamp: 200, tvl: 55n },
      { timestamp: 300, tvl: 0n }, // 55 - 60 clamps to 0
    ]);
  });
});

// ─── scan engine: chunking, retry, fallback, all-or-nothing ──────────────────

function stubClient(impl: Partial<ScanRpcClient>): ScanRpcClient {
  return {
    getBlockNumber: impl.getBlockNumber ?? (async () => VAULT_DEPLOY_BLOCK),
    getAddressLogs: impl.getAddressLogs ?? (async () => []),
    getUsdcTransferLogs: impl.getUsdcTransferLogs ?? (async () => []),
    getBlockTimestamp: impl.getBlockTimestamp ?? (async () => 0),
  };
}

const noSleep = async () => {};

describe("scanOnchainStats engine", () => {
  it("splitRange produces inclusive, gapless, capped sub-ranges", () => {
    const ranges = splitRange(0n, 24_999n, 10_000n);
    expect(ranges).toEqual([
      [0n, 9_999n],
      [10_000n, 19_999n],
      [20_000n, 24_999n],
    ]);
  });

  it("fails over to the next endpoint with ≤maxRange sub-chunks and full coverage when the primary keeps timing out", async () => {
    const latest = VAULT_DEPLOY_BLOCK + 19_999n; // 20k span → two 15k-capped chunks
    const endpoints: RpcEndpoint[] = [
      { url: "primary", maxRange: 15_000n, attempts: 3 },
      { url: "fallback", maxRange: 10_000n, attempts: 2 },
    ];
    const calls: { url: string; kind: string; from: bigint; to: bigint }[] = [];

    const makeClient = (url: string): ScanRpcClient => {
      if (url === "primary") {
        return stubClient({
          getBlockNumber: async () => latest,
          getAddressLogs: async () => {
            throw new Error("request timed out");
          },
          getUsdcTransferLogs: async () => {
            throw new Error("request timed out");
          },
        });
      }
      return stubClient({
        getAddressLogs: async ({ fromBlock, toBlock }) => {
          calls.push({ url, kind: "vault", from: fromBlock, to: toBlock });
          return [];
        },
        getUsdcTransferLogs: async ({ fromBlock, toBlock }) => {
          calls.push({ url, kind: "usdc", from: fromBlock, to: toBlock });
          return [];
        },
      });
    };

    const payload = await scanOnchainStats({ endpoints, makeClient, sleep: noSleep });

    expect(payload.latestBlock).toBe(latest.toString());
    expect(payload.harvests).toEqual([]);
    expect(payload.meta?.retries).toBeGreaterThan(0);
    expect(payload.meta?.endpointsUsed).toContain("fallback");

    // The fallback served everything: gapless coverage of [deploy, latest] for
    // both scans, every sub-range within its 10k cap.
    for (const kind of ["vault", "usdc"]) {
      const ranges = calls
        .filter((c) => c.kind === kind)
        .sort((a, b) => Number(a.from - b.from));
      expect(ranges.length).toBeGreaterThan(0);
      expect(ranges[0].from).toBe(VAULT_DEPLOY_BLOCK);
      expect(ranges[ranges.length - 1].to).toBe(latest);
      for (let i = 0; i < ranges.length; i++) {
        expect(ranges[i].to - ranges[i].from + 1n <= 10_000n).toBe(true);
        if (i > 0) expect(ranges[i].from).toBe(ranges[i - 1].to + 1n);
      }
    }
  });

  it("rejects the whole scan when a chunk fails on every endpoint (no partial data)", async () => {
    const endpoints: RpcEndpoint[] = [
      { url: "a", maxRange: 15_000n, attempts: 2 },
      { url: "b", maxRange: 10_000n, attempts: 1 },
    ];
    const makeClient = (): ScanRpcClient =>
      stubClient({
        getBlockNumber: async () => VAULT_DEPLOY_BLOCK + 100n,
        getAddressLogs: async () => {
          throw new Error("boom");
        },
      });

    await expect(
      scanOnchainStats({ endpoints, makeClient, sleep: noSleep }),
    ).rejects.toThrow(/failed on all RPC endpoints/);
  });

  it("decodes a happy-path scan into the wire payload, timestamps attached, after transient retries", async () => {
    const D = VAULT_DEPLOY_BLOCK;
    const latest = D + 100n; // single chunk
    const endpoints: RpcEndpoint[] = [{ url: "only", maxRange: 15_000n, attempts: 3 }];
    let vaultCalls = 0;

    const makeClient = (): ScanRpcClient =>
      stubClient({
        getBlockNumber: async () => latest,
        getAddressLogs: async () => {
          // First attempt fails — the retry must transparently recover.
          if (++vaultCalls === 1) throw new Error("flaky");
          return [
            vaultLog("Harvested", { usdcIn: 9_000_000n, diemOut: 11n * 10n ** 18n }, D + 50n, TX(20)),
            shareTransferLog(D + 50n, TX(20)),
          ];
        },
        getUsdcTransferLogs: async ({ to }) => [
          {
            blockNumber: D + 60n,
            transactionHash: TX(21),
            args: { from: ADDR(0xfeed), to, value: 2_500_000n },
          } satisfies DecodedTransferLog,
        ],
        getBlockTimestamp: async (bn) => 1_760_000_000 + Number(bn - D),
      });

    const payload = await scanOnchainStats({ endpoints, makeClient, sleep: noSleep });

    expect(payload.harvests).toEqual([
      {
        blockNumber: (D + 50n).toString(),
        txHash: TX(20),
        usdcIn: "9000000",
        diemOut: (11n * 10n ** 18n).toString(),
        timestamp: 1_760_000_050,
      },
    ]);
    expect(payload.inflows).toEqual([
      {
        blockNumber: (D + 60n).toString(),
        txHash: TX(21),
        from: ADDR(0xfeed),
        value: "2500000",
        timestamp: 1_760_000_060,
      },
    ]);
    expect(payload.deposits).toEqual([]);
    expect(payload.meta?.retries).toBe(1);
    expect(payload.meta?.chunkCount).toBe(1);
  });
});

// ─── dashboard hooks: one shared fetch, exact shapes ─────────────────────────

const wagmiMocks = vi.hoisted(() => ({
  useReadContract: vi.fn(() => ({ data: 777_000n, isLoading: false })),
}));

vi.mock("wagmi", () => ({
  useAccount: () => ({ address: undefined, isConnected: false }),
  useBytecode: () => ({ data: undefined, isFetched: false }),
  usePublicClient: () => undefined,
  useReadContract: wagmiMocks.useReadContract,
  useReadContracts: () => ({ data: undefined, isLoading: false, refetch: vi.fn() }),
}));

vi.mock("@/lib/wagmi", () => ({
  VAULT_ADDRESS: "0xa5A9E6D38Ff4b20e99f80039eD637EE1CC521cd2",
  DIEM_ADDRESS: "0xF4d97F2da56e8c3098f3a8D538DB630A2606a024",
  USDC_ADDRESS: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  USDC_DIEM_POOL: "0xBc3231036Ee1ECa03E5F67FEceDC640D21610823",
  VAULT_IS_CONFIGURED: true,
}));

/// hooks.ts caches the snapshot at module scope (that's the feature under
/// test) — re-import a fresh copy per test so tests don't share cache state.
async function freshHooks() {
  vi.resetModules();
  return await import("@/lib/hooks");
}

const realFetch = global.fetch;

afterEach(() => {
  global.fetch = realFetch;
});

beforeEach(() => {
  vi.clearAllMocks();
  wagmiMocks.useReadContract.mockReturnValue({ data: 777_000n, isLoading: false });
});

function samplePayload(): OnchainStatsPayload {
  const now = Math.floor(Date.now() / 1000);
  const D = VAULT_DEPLOY_BLOCK;
  return {
    latestBlock: (D + 1000n).toString(),
    generatedAt: now,
    harvests: [
      { blockNumber: (D + 900n).toString(), txHash: TX(31), usdcIn: "5000000", diemOut: "7000000000000000000", timestamp: now - 3600 },
    ],
    deposits: [
      // One recent (inside 7d), one 10 days old (outside 7d) — pins windowing.
      { blockNumber: (D + 800n).toString(), txHash: TX(32), sender: ADDR(1), owner: ADDR(1), assets: "100000000000000000000", shares: "1", timestamp: now - 7200 },
      { blockNumber: (D + 10n).toString(), txHash: TX(33), sender: ADDR(2), owner: ADDR(2), assets: "50000000000000000000", shares: "1", timestamp: now - 10 * 86_400 },
    ],
    redeemRequests: [],
    lifecycle: [],
    inflows: [
      { blockNumber: (D + 950n).toString(), txHash: TX(34), from: ADDR(3), value: "1230000", timestamp: now - 1800 },
      { blockNumber: (D + 940n).toString(), txHash: TX(35), from: ADDR(3), value: "1000000", timestamp: now - 1900 },
    ],
  };
}

describe("dashboard hooks consume /api/onchain-stats", () => {
  it("three hooks rendered together fetch the snapshot exactly once and rebuild their old shapes", async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify(samplePayload()), { status: 200 }));
    global.fetch = fetchSpy as unknown as typeof fetch;

    const { useVaultActivity, useVaultActivityWindow, useVaultRevenue } = await freshHooks();
    const { result } = renderHook(() => ({
      activity: useVaultActivity(),
      window: useVaultActivityWindow("7d"),
      revenue: useVaultRevenue(),
    }));

    await waitFor(() => expect(result.current.activity.isLoading).toBe(false));
    await waitFor(() => expect(result.current.revenue.isLoading).toBe(false));

    // The whole point of the shared snapshot: one request, not three.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith("/api/onchain-stats");

    // useVaultActivity: full-life rows, bigints restored, newest-first.
    const a = result.current.activity;
    expect(a.harvests[0].usdcIn).toBe(5_000_000n);
    expect(a.deposits).toHaveLength(2);
    expect(a.lastHarvestTimestamp).toBe(a.harvests[0].timestamp);
    expect(a.tvlSeries.length).toBeGreaterThan(0);
    expect(typeof a.tvlSeries[0].tvl).toBe("bigint");

    // useVaultActivityWindow("7d"): the 10-day-old deposit is filtered out.
    const w = result.current.window;
    expect(w.deposits).toHaveLength(1);
    expect(w.deposits[0].txHash).toBe(TX(32));
    expect(w.windowBlocks).toBe(302_400n);

    // useVaultRevenue: inflows + cumulative from the snapshot, live balance
    // still comes from the wagmi read.
    const r = result.current.revenue;
    expect(r.inflows).toHaveLength(2);
    expect(r.cumulativeUsdc).toBe(2_230_000n);
    expect(r.unharvestedUsdc).toBe(777_000n);
    expect(r.balanceLoading).toBe(false);
  });

  it("a failed route response settles the hooks as not-loading with empty rows (old catch-path contract)", async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ error: "scan failed" }), { status: 503 }));
    global.fetch = fetchSpy as unknown as typeof fetch;

    const { useVaultActivity } = await freshHooks();
    const { result } = renderHook(() => useVaultActivity());

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.harvests).toEqual([]);
    expect(result.current.tvlSeries).toEqual([]);
    expect(fetchSpy).toHaveBeenCalled();
  });
});
