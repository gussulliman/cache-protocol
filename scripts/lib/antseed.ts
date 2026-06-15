/**
 * antseed.com marketplace client — SELLER (provider) side.
 *
 * ┌──────────────────────────────────────────────────────────────────────────┐
 * │  AntSeed is an open, GPL-3.0, peer-to-peer AI **inference marketplace**     │
 * │  (github.com/AntSeed/antseed), settling **USDC on Base** via payment        │
 * │  channels. It is NOT a vault — cache sells *through* it as a provider,       │
 * │  exactly the §11-compatible relationship we have with Surplus. Revenue       │
 * │  arrives as USDC, so it routes through the existing harvest() USDC→DIEM       │
 * │  swap — no payout redesign needed.                                          │
 * │                                                                            │
 * │  This file has TWO surfaces, with very different verification status:        │
 * │                                                                            │
 * │  1. ON-CHAIN layer (✅ VERIFIED from the GPL-3.0 source, 2026-06-06):        │
 * │     contract addresses, ABIs, events, the EIP-712 SpendingAuth/ReserveAuth   │
 * │     vouchers, and the protocol fee. These are read straight from the repo    │
 * │     (packages/contracts/*.sol, packages/node/src/payments/evm/*). Used for   │
 * │     monitoring our settled volume on-chain. See ANTSEED_SPEC.md.            │
 * │                                                                            │
 * │  2. LOCAL-NODE ADMIN API (⚠️ INFERRED — shape NOT publicly documented):      │
 * │     AntSeed sellers run a local node (`antseed seller start`) whose pricing   │
 * │     lives in `~/.antseed/config.json` (`pricing`, `services`, `baseUrl`).    │
 * │     The node's HTTP control surface (list our services, read market data,    │
 * │     patch our price) is what the pricer's AntSeed channel talks to at         │
 * │     ANTSEED_BASE_URL. Its exact request/response schema is NOT published in   │
 * │     the lightpaper/FAQ/README, so the shapes below are INFERRED and the       │
 * │     whole channel is gated OFF unless ANTSEED_BASE_URL is explicitly set      │
 * │     (by default it is not). Write paths are DO NOT RUN until live-tested.    │
 * └──────────────────────────────────────────────────────────────────────────┘
 *
 * Patterned after scripts/lib/surplus.ts (HTTP marketplace client) with the
 * on-chain settlement layer that AntSeed's USDC-on-Base payment channels require.
 */
import {parseAbi} from "viem";

// NOTE: this module deliberately does NOT import ./viem.js or ./env.js at the top level.
// Those modules call required() / construct a wallet from OPERATOR_PRIVATE_KEY at load
// time and would throw when env is absent (e.g. under `npm test`). The pure constants,
// ABIs, EIP-712 defs, and the HTTP client below need no env, so they stay import-safe;
// the one on-chain read helper lazy-imports viem at call time.

// ═══════════════════════════════════════════════════════════════════════════
//  ON-CHAIN LAYER — ✅ VERIFIED from github.com/AntSeed/antseed (2026-06-06)
//  Source: packages/node/src/payments/evm/chain-config.ts (Base mainnet, 8453),
//  packages/contracts/{AntseedChannels,AntseedDeposits,AntseedStaking}.sol,
//  packages/node/src/payments/evm/signatures.ts.
// ═══════════════════════════════════════════════════════════════════════════

/** Base-mainnet (chainId 8453) deployment addresses, declared in the repo's chain-config. */
export const ANTSEED_CONTRACTS = {
    chainId: 8453,
    usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    deposits: "0x0F7a3a8f4Da01637d1202bb5443fcF7F88F99fD2",
    channels: "0xBA66d3b4fbCf472F6F11D6F9F96aaCE96516F09d",
    staking: "0x3652E6B22919bd322A25723B94BB207602E5c8e6",
    identityRegistry: "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432", // ERC-8004
    ants: "0xa87EE81b2C0Bc659307ca2D9ffdC38514DD85263",
    stats: "0x15649ff076bfa5e37e24ee3154a00503149954fd",
    /** Channels/Stats deploy block — the floor for an event scan. */
    deployBlock: 44469557n,
} as const;

/**
 * Protocol platform fee taken on every channel settlement, in basis points.
 * VERIFIED default `PLATFORM_FEE_BPS = 200` (2%) in AntseedChannels.sol; owner-settable
 * up to MAX_PLATFORM_FEE_BPS = 1000 (10%); forced to 0 when protocolReserve is unset.
 *
 * NOTE: this 2% protocol fee is the ONLY cut a *direct* seller pays. The separate 10%
 * "DIEM Provider Capacity Program" fee applies ONLY when selling through the DiemStakingProxy
 * facade — which cache does NOT do (that facade is the AntSeed DIEM vault; §11 says don't
 * deposit). The antseed.com FAQ states 4%, but the on-chain default is 2% — trust the chain.
 */
export const ANTSEED_PLATFORM_FEE_BPS = 200;

/** VERIFIED: a direct seller must be staked ≥ MIN_SELLER_STAKE = 10 USDC (6 decimals). */
export const ANTSEED_MIN_SELLER_STAKE_USDC = 10_000_000n;

/**
 * AntseedChannels ABI — the events + seller-called functions needed to monitor our
 * settled volume and (if ever wired) submit settlements. Signatures are VERIFIED against
 * AntseedChannels.sol and the SDK channels-client. `ChannelSettled.delta` is the USDC
 * settled in that round; `platformFee` is the protocol cut taken from it.
 */
export const antseedChannelsAbi = parseAbi([
    "event Reserved(bytes32 indexed channelId, address indexed buyer, address indexed seller, uint128 maxAmount)",
    "event ChannelSettled(bytes32 indexed channelId, address indexed buyer, address indexed seller, uint128 cumulativeAmount, uint128 delta, uint128 totalSettled, uint256 platformFee, bytes metadata)",
    "event ChannelClosed(bytes32 indexed channelId, address indexed buyer, address indexed seller, uint128 settledAmount, uint128 refund)",
    "event ChannelTopUp(bytes32 indexed channelId, address indexed buyer, address indexed seller, uint128 additionalAmount, uint128 newDeposit)",
    "function reserve(address buyer, bytes32 salt, uint128 maxAmount, uint256 deadline, bytes buyerSig)",
    "function settle(bytes32 channelId, uint128 cumulativeAmount, bytes metadata, bytes buyerSig)",
    "function close(bytes32 channelId, uint128 finalAmount, bytes metadata, bytes buyerSig)",
]);

/** AntseedDeposits ABI — buyer-funding events (informational for monitoring). */
export const antseedDepositsAbi = parseAbi([
    "event Deposited(address indexed buyer, uint256 amount)",
    "event WithdrawalExecuted(address indexed buyer, uint256 amount)",
    "event OperatorSet(address indexed buyer, address indexed operator)",
]);

/**
 * EIP-712 voucher definitions — VERIFIED from AntseedChannels.sol typehashes and the SDK.
 * The BUYER signs these off-chain; the SELLER submits them on-chain via settle/reserve.
 * cache, as a seller, never signs a SpendingAuth — it only *receives and submits* them.
 * (Exported for completeness/monitoring; cache does not mint vouchers.)
 */
export const ANTSEED_EIP712 = {
    /** Domain for SpendingAuth + ReserveAuth (verifyingContract = AntseedChannels addr). */
    channelsDomain: {
        name: "AntseedChannels",
        version: "1",
        chainId: ANTSEED_CONTRACTS.chainId,
        verifyingContract: ANTSEED_CONTRACTS.channels as `0x${string}`,
    },
    types: {
        SpendingAuth: [
            {name: "channelId", type: "bytes32"},
            {name: "cumulativeAmount", type: "uint256"},
            {name: "metadataHash", type: "bytes32"},
        ],
        ReserveAuth: [
            {name: "channelId", type: "bytes32"},
            {name: "maxAmount", type: "uint128"},
            {name: "deadline", type: "uint256"},
        ],
    },
} as const;

/**
 * Read our settled USDC volume from on-chain ChannelSettled events where we are the seller.
 * Read-only (publicClient) — safe to run. Sums `delta` (USDC, 6 decimals) over the window.
 *
 * @param seller  the on-chain seller address (the EOA that ran `reserve()` / staked).
 *                NOTE: per the AntSeed source, channel payouts land on the seller =
 *                msg.sender of reserve(), NOT an arbitrary address. A contract wallet
 *                (the vault) cannot be the *direct* seller via the signature path — see
 *                ANTSEED_SPEC.md "Outreach answers" (a). Monitor the operator EOA here.
 */
export async function getSettledVolumeUsdc(
    seller: `0x${string}`,
    fromBlock: bigint = ANTSEED_CONTRACTS.deployBlock,
): Promise<{totalDeltaUsdc: bigint; totalFeeUsdc: bigint; settlements: number}> {
    // Lazy import: keeps this module import-safe when env is absent (see top-of-file note).
    const {publicClient} = await import("./viem.js");
    const toBlock = await publicClient.getBlockNumber();
    const logs = await publicClient.getContractEvents({
        address: ANTSEED_CONTRACTS.channels as `0x${string}`,
        abi: antseedChannelsAbi,
        eventName: "ChannelSettled",
        args: {seller},
        fromBlock,
        toBlock,
    });
    let totalDeltaUsdc = 0n;
    let totalFeeUsdc = 0n;
    for (const l of logs) {
        totalDeltaUsdc += BigInt(l.args.delta ?? 0n);
        totalFeeUsdc += BigInt(l.args.platformFee ?? 0n);
    }
    return {totalDeltaUsdc, totalFeeUsdc, settlements: logs.length};
}

// ═══════════════════════════════════════════════════════════════════════════
//  LOCAL-NODE ADMIN API — ⚠️ INFERRED shape (NOT publicly documented)
//
//  AntSeed sellers run a local node; pricing lives in `~/.antseed/config.json`.
//  The node exposes an HTTP control surface (default buyer API localhost:8377/v1
//  per the docs; the seller/admin surface mounts on the same node). The exact
//  request/response schema for listing our services, reading aggregated market
//  data, and patching our price is NOT published — so everything below is
//  INFERRED, modelled on Surplus/carpe-diem, and the whole channel is gated OFF
//  unless ANTSEED_BASE_URL is explicitly set. Write paths are DO NOT RUN until a
//  human live-tests them against the real node. See ANTSEED_SPEC.md "Open gaps".
// ═══════════════════════════════════════════════════════════════════════════

/** Operator node control root. Defaults to the documented local node; overridable. */
const BASE_URL = (process.env.ANTSEED_BASE_URL ?? "http://localhost:8377").replace(/\/$/, "");

/** Optional bearer for the node admin surface (if the node is configured with one). */
const ADMIN_TOKEN = process.env.ANTSEED_ADMIN_TOKEN;

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
    const url = `${BASE_URL}${path}`;
    const headers: Record<string, string> = {"Content-Type": "application/json"};
    if (ADMIN_TOKEN) headers["Authorization"] = `Bearer ${ADMIN_TOKEN}`;
    // Mirror Surplus's transient-429 retry with linear backoff.
    const maxAttempts = 5;
    for (let attempt = 1; ; attempt++) {
        const res = await fetch(url, {...init, headers: {...headers, ...(init.headers ?? {})}});
        if (res.ok) return (await res.json()) as T;
        const body = await res.text();
        const retriable = res.status === 429 && /slow down|rate.?limit.?exceeded/i.test(body);
        if (retriable && attempt < maxAttempts) {
            await new Promise((r) => setTimeout(r, 3000 * attempt));
            continue;
        }
        throw new Error(`AntSeed ${init.method ?? "GET"} ${path} -> ${res.status}: ${body.slice(0, 300)}`);
    }
}

/** Whether the AntSeed channel is configured (opt-in). Off unless ANTSEED_BASE_URL is set. */
export function antseedConfigured(): boolean {
    return !!process.env.ANTSEED_BASE_URL;
}

/** ⚠️ INFERRED — our priced provider service for one model on the AntSeed node. */
export type AntseedOffer = {
    id: string;
    model: string;
    /** Provider type — cache runs an "api-proxy" provider pointing at Venice. */
    provider_type?: string;
    price_input_per_1m?: number;
    price_output_per_1m?: number;
    /** On-chain seller / settlement recipient (the staked operator address). */
    payout_address?: string;
    cap_daily_usd?: number;
    active: boolean;
};

/** ⚠️ INFERRED — one competitor row in the aggregated market for a model. */
export type AntseedMarketOffer = {
    offer_id: string;
    price_input_per_1m?: number | null;
    price_output_per_1m?: number | null;
    available?: boolean | null;
    healthy?: boolean | null;
    volume_24h_usd?: number | null;
};

/** ⚠️ INFERRED — aggregated market data for a model (competitor book + direct price). */
export type AntseedMarket = {
    model: string;
    offers: AntseedMarketOffer[];
    direct_price?: {
        input_per_1m?: number | null;
        output_per_1m?: number | null;
    };
    volume_24h_usd?: number | null;
};

/** List our own active offers/services on the node. ⚠️ INFERRED endpoint shape. */
export async function listOffers(): Promise<AntseedOffer[]> {
    return call<AntseedOffer[]>("/seller/offers");
}

/**
 * Read aggregated market data for one model (competitor offers + direct price), so the
 * pricer can compute a P25-of-healthy reference. Returns null if the model isn't in the
 * node's market view (e.g. niche Venice-only model). ⚠️ INFERRED endpoint shape.
 */
export async function getMarket(model: string): Promise<AntseedMarket | null> {
    try {
        return await call<AntseedMarket>(`/market/${encodeURIComponent(model)}`);
    } catch (e) {
        if ((e as Error).message.includes("404")) return null;
        throw e;
    }
}

export type PatchOfferInput = {
    price_input_per_1m?: number;
    price_output_per_1m?: number;
};

/**
 * ⛔ DO NOT RUN until live-tested. PATCH our PRICE for one offer (pricer.ts's domain).
 * Writes pricing into the node config; the node re-announces capacity on the DHT.
 * ⚠️ INFERRED endpoint shape.
 */
export async function patchOffer(offerId: string, patch: PatchOfferInput): Promise<AntseedOffer> {
    return call<AntseedOffer>(`/seller/offers/${offerId}`, {
        method: "PATCH",
        body: JSON.stringify(patch),
    });
}

export type PatchOfferConfigInput = {
    cap_daily_usd?: number | null;
    payout_address?: string;
    active?: boolean;
};

/**
 * ⛔ DO NOT RUN until live-tested. PATCH an offer's CONFIG — caps / payout / active
 * (register-antseed.ts's domain; deliberately separate from price so the reconciler
 * and the pricer never fight). ⚠️ INFERRED endpoint shape.
 */
export async function patchOfferConfig(offerId: string, patch: PatchOfferConfigInput): Promise<AntseedOffer> {
    return call<AntseedOffer>(`/seller/offers/${offerId}/config`, {
        method: "PATCH",
        body: JSON.stringify(patch),
    });
}

export type CreateOfferInput = {
    model: string;
    /** "api-proxy" — cache proxies inference to Venice. */
    provider_type: string;
    /** The upstream Venice inference base URL the proxy points at. */
    upstream_base_url: string;
    /** The upstream Venice API key (secret — lives in node env, not the offer body). */
    api_key: string;
    price_input_per_1m?: number;
    price_output_per_1m?: number;
    cap_daily_usd?: number;
    /** On-chain settlement recipient (the staked operator address; see ANTSEED_SPEC §payout). */
    payout_address?: string;
};

/**
 * ⛔ DO NOT RUN until live-tested. Register/ensure one API-proxy provider offer for a model.
 * ⚠️ INFERRED endpoint shape — the real node likely takes a richer config object.
 */
export async function createOffer(input: CreateOfferInput): Promise<AntseedOffer> {
    return call<AntseedOffer>("/seller/offers", {
        method: "POST",
        body: JSON.stringify(input),
    });
}

/**
 * Default upstream for cache's api-proxy provider — Venice's public inference API.
 * Kept as a literal (not imported from env.js) so this module stays import-safe without
 * env; it must match VENICE_BASE_URL in lib/env.ts.
 */
export const ANTSEED_UPSTREAM_BASE_URL = "https://api.venice.ai/api/v1";
