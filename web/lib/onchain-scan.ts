// Server-side chunked event scan for /api/onchain-stats.
//
// Why this exists: the dashboard used to run these scans in every visitor's
// browser — ~18 × 45k-block eth_getLogs chunks plus per-block timestamp
// lookups against public RPCs. Measured 2026-06-12 from a residential
// connection, single chunks timed out at 45s and 5 of 8 parallel chunks
// failed, so the dashboard rendered "no activity" despite real events
// on-chain. Moving the scan here means it runs ~once a minute total (CDN
// cached), from datacenter egress, with retries and endpoint fallback — and a
// failed chunk fails the WHOLE response (503) instead of silently rendering
// as an empty feed.
//
// Server-only: imported by app/api/onchain-stats/route.ts (and tests). Do not
// import from client components — it would drag scan plumbing into the bundle.

import { createPublicClient, http, parseAbiItem } from "viem";
import {
  buildInflowRows,
  buildVaultRows,
  CANONICAL_VAULT_ADDRESS,
  parseVaultEventLogs,
  USDC_ADDRESS,
  VAULT_DEPLOY_BLOCK,
  type DecodedTransferLog,
  type OnchainStatsPayload,
  type RawLog,
} from "./onchain-stats";

// ─── Tuning ───────────────────────────────────────────────────────────────────

/// Blocks per eth_getLogs request. Conservative on purpose: the client-side
/// scan used 45k (publicnode's cap is 50k) and still saw chunk timeouts; 15k
/// keeps each request small enough to complete fast and cheap to retry.
const CHUNK_BLOCKS = 15_000n;

/// Max getLogs requests in flight at once. The scan is one server-side job,
/// not a per-visitor fan-out, so modest parallelism is enough to finish in
/// seconds without tripping public-RPC throttling.
const SCAN_CONCURRENCY = 4;

/// Block-timestamp lookups are much cheaper than getLogs (single-block
/// eth_getBlockByNumber) but there's one per event-bearing block — they
/// dominate call count once the vault has history, so they get more lanes.
const TIMESTAMP_CONCURRENCY = 8;

/// Per-request timeout. Public Base RPCs either answer getLogs in well under a
/// second or black-hole the request (measured 45s+ hangs) — cut losses early
/// and retry/fail over instead.
const RPC_TIMEOUT_MS = 8_000;

/// Exponential backoff base between retry attempts on the same endpoint
/// (300ms, then 600ms).
const BACKOFF_BASE_MS = 300;

/// After this many consecutive task-level failures, an endpoint is skipped for
/// the remainder of the scan (unless every endpoint has tripped). Bounds the
/// worst case where the primary black-holes every request: only the first few
/// chunks pay the full retry cost, the rest go straight to a working fallback.
const BREAKER_TRIP_AFTER = 3;

// ─── Endpoints ────────────────────────────────────────────────────────────────

export type RpcEndpoint = {
  url: string;
  /// Largest getLogs block span this endpoint accepts; wider chunks are split
  /// into sub-ranges of this size before being sent.
  maxRange: bigint;
  /// Attempts (with backoff) before failing over to the next endpoint.
  attempts: number;
};

/// Ordered fallback list. Resolution for the primary: BASE_RPC_URL (server-only,
/// lets ops point at a keyed provider without leaking it to the client) →
/// NEXT_PUBLIC_BASE_RPC_URL (what the dapp itself uses) → publicnode.
///
/// Fallbacks were chosen by probing every well-known public Base RPC with this
/// scan's actual queries (10k-block getLogs, address-wide and topic-filtered,
/// 2026-06-13): mainnet.base.org and base.gateway.tenderly.co both serve them
/// in well under 2s even at burst-of-8. The rest are unusable for getLogs —
/// drpc free tier rejects topic queries outright ("upgrade your tier"),
/// blastapi caps at 10 BLOCKS, 1rpc at 50, meowrpc doesn't support the method,
/// llamarpc/blockpi/omniatech answer with HTML, ankr/zan demand API keys.
/// Both fallbacks cap eth_getLogs ranges around 10k blocks, so wider chunks
/// are sub-split to that.
export function defaultEndpoints(): RpcEndpoint[] {
  const primary =
    process.env.BASE_RPC_URL ||
    process.env.NEXT_PUBLIC_BASE_RPC_URL ||
    "https://base.publicnode.com";
  const endpoints: RpcEndpoint[] = [{ url: primary, maxRange: CHUNK_BLOCKS, attempts: 3 }];
  const fallbacks: RpcEndpoint[] = [
    { url: "https://mainnet.base.org", maxRange: 10_000n, attempts: 3 },
    { url: "https://base.gateway.tenderly.co", maxRange: 10_000n, attempts: 3 },
  ];
  for (const fb of fallbacks) if (fb.url !== primary) endpoints.push(fb);
  return endpoints;
}

// ─── RPC client seam (injectable for tests) ───────────────────────────────────

/// The four calls the scan makes, shaped exactly for this scan so tests can
/// stub them without re-implementing viem's overloads.
export type ScanRpcClient = {
  getBlockNumber(): Promise<bigint>;
  /// Every log emitted by `address` in [fromBlock, toBlock], undecoded.
  getAddressLogs(p: {
    address: `0x${string}`;
    fromBlock: bigint;
    toBlock: bigint;
  }): Promise<RawLog[]>;
  /// USDC Transfer logs with the indexed `to` topic filter, args decoded.
  getUsdcTransferLogs(p: {
    usdc: `0x${string}`;
    to: `0x${string}`;
    fromBlock: bigint;
    toBlock: bigint;
  }): Promise<DecodedTransferLog[]>;
  getBlockTimestamp(blockNumber: bigint): Promise<number>;
};

const transferEvent = parseAbiItem(
  "event Transfer(address indexed from, address indexed to, uint256 value)",
);

/// Real adapter: one viem public client per endpoint. retryCount: 0 because
/// THIS module owns retry policy — viem's built-in retries would silently
/// multiply ours. No `chain` config: every call this scan makes (getLogs /
/// getBlock / getBlockNumber) is chain-agnostic over an explicit transport,
/// and importing viem/chains would drag the full chain registry into the
/// server bundle (webpack flags its ox/tempo dep).
export function viemScanClient(url: string): ScanRpcClient {
  const client = createPublicClient({
    transport: http(url, { timeout: RPC_TIMEOUT_MS, retryCount: 0 }),
  });
  return {
    getBlockNumber: () => client.getBlockNumber(),
    getAddressLogs: async ({ address, fromBlock, toBlock }) =>
      (await client.getLogs({ address, fromBlock, toBlock })) as unknown as RawLog[],
    getUsdcTransferLogs: async ({ usdc, to, fromBlock, toBlock }) => {
      const logs = await client.getLogs({
        address: usdc,
        event: transferEvent,
        args: { to },
        fromBlock,
        toBlock,
      });
      // viem decodes args when an event filter is passed; drop anything that
      // somehow failed to decode rather than emit a malformed row.
      return logs
        .filter((l) => l.args && l.args.from !== undefined && l.args.value !== undefined)
        .map((l) => ({
          blockNumber: l.blockNumber,
          transactionHash: l.transactionHash,
          args: l.args as DecodedTransferLog["args"],
        }));
    },
    getBlockTimestamp: async (blockNumber) =>
      Number((await client.getBlock({ blockNumber })).timestamp),
  };
}

// ─── Engine ───────────────────────────────────────────────────────────────────

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/// First line of the error, preferring viem's `details` (the raw RPC error
/// body, e.g. "over rate limit") over its generic "RPC Request failed."
function errMsg(e: unknown): string {
  if (e instanceof Error) {
    const viemDetails = (e as { details?: string }).details;
    return (viemDetails || e.message).split("\n")[0];
  }
  return String(e);
}

/// Rate-limit-shaped errors deserve a longer pause than transient flakes —
/// public RPC limits clear within a second or two, and hammering straight
/// back guarantees the remaining attempts burn out instantly.
function isRateLimitError(e: unknown): boolean {
  return /rate.?limit|too many|429|capacity|exceeded/i.test(errMsg(e));
}

/// Inclusive [from, to] split into spans of at most `maxSpan` blocks.
export function splitRange(
  from: bigint,
  to: bigint,
  maxSpan: bigint,
): Array<readonly [bigint, bigint]> {
  const out: Array<readonly [bigint, bigint]> = [];
  for (let f = from; f <= to; f += maxSpan) {
    const t = f + maxSpan - 1n <= to ? f + maxSpan - 1n : to;
    out.push([f, t] as const);
  }
  return out;
}

/// Bounded-concurrency map that preserves input order and fails fast: once any
/// item rejects, idle workers stop pulling new items (in-flight ones finish).
async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failed) {
      const i = next++;
      if (i >= items.length) return;
      try {
        results[i] = await fn(items[i], i);
      } catch (e) {
        failed = true;
        throw e;
      }
    }
  });
  await Promise.all(workers);
  return results;
}

type ScanContext = {
  endpoints: RpcEndpoint[];
  clients: Map<string, ScanRpcClient>;
  sleep: (ms: number) => Promise<void>;
  /// Consecutive task-level failures per endpoint URL (circuit breaker).
  breakerFails: Map<string, number>;
  counters: { retries: number; used: Set<string> };
};

/// Run one logical task (a chunk scan or a block lookup) against the endpoint
/// list: per-endpoint retries with exponential backoff, then fail over to the
/// next endpoint. Throws only after every endpoint is exhausted — the caller
/// treats that as fatal for the whole response.
///
/// Three load-shaping behaviors, all measured-in (2026-06-13 degraded-network
/// runs):
///   • Breaker: endpoints that fail BREAKER_TRIP_AFTER consecutive tasks with
///     hard errors are skipped while any healthy endpoint remains — a
///     black-holing primary otherwise costs attempts × timeout on every task.
///   • Rate-limit bounce: a rate-limit-shaped error moves to the NEXT endpoint
///     immediately (no backoff sleep, no breaker blame — the endpoint is
///     alive, just throttling). If a whole pass over the endpoints was
///     rate-limited, sleep once and make a second pass.
///   • Rotation: `rotation` (the caller's task index) round-robins the
///     fallback order so concurrent tasks spread across fallbacks instead of
///     piling onto one and tripping its limiter; the primary always stays
///     first while healthy.
async function withFallback<T>(
  ctx: ScanContext,
  label: string,
  run: (client: ScanRpcClient, ep: RpcEndpoint) => Promise<T>,
  rotation = 0,
): Promise<T> {
  const tripped = (ep: RpcEndpoint) =>
    (ctx.breakerFails.get(ep.url) ?? 0) >= BREAKER_TRIP_AFTER;
  const anyHealthy = ctx.endpoints.some((ep) => !tripped(ep));
  let usable = anyHealthy ? ctx.endpoints.filter((ep) => !tripped(ep)) : [...ctx.endpoints];

  const head = usable.length > 0 && usable[0] === ctx.endpoints[0] ? [usable[0]] : [];
  const tail = usable.slice(head.length);
  if (tail.length > 1) {
    const r = rotation % tail.length;
    usable = [...head, ...tail.slice(r), ...tail.slice(0, r)];
  }

  const errors: string[] = [];
  for (let pass = 0; pass < 2; pass++) {
    let sawRateLimit = false;
    for (const ep of usable) {
      const client = ctx.clients.get(ep.url)!;
      let hardFailure = false;
      for (let attempt = 1; attempt <= ep.attempts; attempt++) {
        try {
          const out = await run(client, ep);
          ctx.counters.used.add(ep.url);
          ctx.breakerFails.set(ep.url, 0);
          return out;
        } catch (e) {
          ctx.counters.retries++;
          errors.push(`${ep.url} (attempt ${attempt}/${ep.attempts}): ${errMsg(e)}`);
          if (isRateLimitError(e)) {
            sawRateLimit = true;
            break; // bounce to the next endpoint now
          }
          hardFailure = true;
          if (attempt < ep.attempts) await ctx.sleep(BACKOFF_BASE_MS * 2 ** (attempt - 1));
        }
      }
      if (hardFailure) {
        ctx.breakerFails.set(ep.url, (ctx.breakerFails.get(ep.url) ?? 0) + 1);
      }
    }
    if (!sawRateLimit) break; // hard failures everywhere — a second pass won't help
    if (pass === 0) await ctx.sleep(1_500); // let throttles clear, then one rescue pass
  }
  throw new Error(`${label} failed on all RPC endpoints — ${errors.join(" | ")}`);
}

// ─── Scan ─────────────────────────────────────────────────────────────────────

export type ScanOptions = {
  /// Override the endpoint list (tests).
  endpoints?: RpcEndpoint[];
  /// Override the client factory (tests).
  makeClient?: (url: string) => ScanRpcClient;
  /// Override backoff sleeping (tests run with a no-op).
  sleep?: (ms: number) => Promise<void>;
};

/// Scan everything the dashboard renders — the 6 vault event types (harvests,
/// deposits, redeem requests, batch flush/drain/claim) and USDC Transfer
/// inflows into the vault — from the vault deploy block to the chain tip, and
/// resolve every referenced block timestamp. All-or-nothing: any chunk that
/// fails on every endpoint rejects the whole scan.
export async function scanOnchainStats(opts: ScanOptions = {}): Promise<OnchainStatsPayload> {
  const startedAt = Date.now();
  const vault =
    (process.env.NEXT_PUBLIC_VAULT_ADDRESS as `0x${string}` | undefined) ||
    CANONICAL_VAULT_ADDRESS;

  const endpoints = opts.endpoints ?? defaultEndpoints();
  const makeClient = opts.makeClient ?? viemScanClient;
  const ctx: ScanContext = {
    endpoints,
    clients: new Map(endpoints.map((ep) => [ep.url, makeClient(ep.url)])),
    sleep: opts.sleep ?? sleepMs,
    breakerFails: new Map(),
    counters: { retries: 0, used: new Set<string>() },
  };

  const latest = await withFallback(ctx, "getBlockNumber", (c) => c.getBlockNumber());
  const chunks = splitRange(VAULT_DEPLOY_BLOCK, latest, CHUNK_BLOCKS);

  // Canary: one FULL-SIZE chunk getLogs against the primary before unleashing
  // the pool. Some networks black-hole publicnode's wide getLogs while small
  // calls (getBlockNumber, even 1-block getLogs) still answer — measured
  // 2026-06-13: every 15k-block getLogs hung to timeout and the breaker only
  // tripped after the first wave of chunks each burned attempts × 8s, a 104s
  // scan. A failed representative canary pre-trips the primary's breaker so
  // every chunk goes straight to a working fallback; a healthy primary pays
  // one duplicate sub-second call.
  if (endpoints.length > 1 && chunks.length > 0) {
    const primary = endpoints[0];
    const [canaryFrom, canaryTo] = chunks[0];
    try {
      await ctx.clients
        .get(primary.url)!
        .getAddressLogs({ address: vault, fromBlock: canaryFrom, toBlock: canaryTo });
    } catch (e) {
      ctx.counters.retries++;
      ctx.breakerFails.set(primary.url, BREAKER_TRIP_AFTER);
      console.warn(`[onchain-scan] primary ${primary.url} failed canary getLogs (${errMsg(e)}); failing over`);
    }
  }

  // Vault logs: one address-wide getLogs per chunk (decoded locally) instead of
  // six per-event scans — same data, a sixth of the requests.
  const vaultChunks = await mapLimit(chunks, SCAN_CONCURRENCY, ([from, to], i) =>
    withFallback(
      ctx,
      `vault logs [${from}, ${to}]`,
      async (client, ep) => {
        const out: RawLog[] = [];
        for (const [f, t] of splitRange(from, to, ep.maxRange)) {
          out.push(...(await client.getAddressLogs({ address: vault, fromBlock: f, toBlock: t })));
        }
        return out;
      },
      i,
    ),
  );

  // USDC inflows: Transfer(*, vault) via the indexed `to` topic.
  const usdcChunks = await mapLimit(chunks, SCAN_CONCURRENCY, ([from, to], i) =>
    withFallback(
      ctx,
      `usdc inflow logs [${from}, ${to}]`,
      async (client, ep) => {
        const out: DecodedTransferLog[] = [];
        for (const [f, t] of splitRange(from, to, ep.maxRange)) {
          out.push(
            ...(await client.getUsdcTransferLogs({
              usdc: USDC_ADDRESS,
              to: vault,
              fromBlock: f,
              toBlock: t,
            })),
          );
        }
        return out;
      },
      // Offset so the two phases don't fall into the same rotation rhythm.
      i + 1,
    ),
  );

  const parsedVault = parseVaultEventLogs(vaultChunks.flat());
  const inflowLogs = usdcChunks.flat();

  // Resolve every distinct block timestamp exactly once.
  const blockNums = new Set<bigint>();
  for (const l of parsedVault) blockNums.add(l.blockNumber);
  for (const l of inflowLogs) blockNums.add(l.blockNumber);
  const tsEntries = await mapLimit([...blockNums], TIMESTAMP_CONCURRENCY, async (bn, i) => {
    const t = await withFallback(ctx, `block ${bn} timestamp`, (c) => c.getBlockTimestamp(bn), i);
    return [bn.toString(), t] as const;
  });
  const tsOf = new Map<string, number>(tsEntries);
  const ts = (bn: bigint): number => {
    const t = tsOf.get(bn.toString());
    if (t === undefined) throw new Error(`missing timestamp for block ${bn}`);
    return t;
  };

  return {
    latestBlock: latest.toString(),
    generatedAt: Math.floor(Date.now() / 1000),
    ...buildVaultRows(parsedVault, ts),
    inflows: buildInflowRows(inflowLogs, ts),
    meta: {
      spanBlocks: Number(latest - VAULT_DEPLOY_BLOCK + 1n),
      chunkCount: chunks.length,
      retries: ctx.counters.retries,
      endpointsUsed: [...ctx.counters.used],
      durationMs: Date.now() - startedAt,
    },
  };
}
