/**
 * AntSeed channel unit tests — node:test (built-in, no extra deps).
 *
 * Follows the pricer.test.ts pattern: the pure pricing logic lives in
 * lib/pricer-core.ts and is exercised here against AntSeed-shaped market fixtures,
 * mapped through the same helper the pricer's AntSeed channel uses. Plus assertions
 * on antseed.ts's pure, env-free exports — the VERIFIED on-chain constants, contract
 * addresses, and EIP-712 voucher definitions read from the GPL-3.0 AntSeed source
 * (see lib/ANTSEED_SPEC.md "Outreach answers from public sources").
 *
 * Run:  node --test --import tsx/esm antseed.test.ts
 * (wired into package.json scripts.test alongside pricer.test.ts)
 */

import {test, describe, afterEach} from "node:test";
import assert from "node:assert/strict";
import {plan, computeReference, type OfferBook, type OurOffer, type PricerConfig} from "./lib/pricer-core.js";
import {
    antseedConfigured,
    ANTSEED_CONTRACTS,
    ANTSEED_PLATFORM_FEE_BPS,
    ANTSEED_MIN_SELLER_STAKE_USDC,
    ANTSEED_EIP712,
    ANTSEED_UPSTREAM_BASE_URL,
    type AntseedMarket,
    type AntseedMarketOffer,
} from "./lib/antseed.js";

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const OUR_ID = "our-antseed-offer";

const DEFAULT_CONFIG: PricerConfig = {
    referencePercentile: 0.25,
    undercutFrac: 0.05,
    minMultiplierFrac: 0.25,
    churnFrac: 0.02,
};

function makeOffer(overrides: Partial<OurOffer> = {}): OurOffer {
    return {
        id: OUR_ID,
        model: "llama-3.3-70b",
        price_input_per_1m: 5.0,
        price_output_per_1m: 10.0,
        ...overrides,
    };
}

/** Build an AntSeed market. First entry is always our own offer (offer_id = OUR_ID). */
function makeMarket(
    competitors: Array<{input: number; output: number; healthy?: boolean; available?: boolean}>,
    directIn = 5.0,
    directOut = 10.0,
): AntseedMarket {
    const offers: AntseedMarketOffer[] = [
        {offer_id: OUR_ID, price_input_per_1m: 5.0, price_output_per_1m: 10.0, healthy: true, available: true},
        ...competitors.map((c, i) => ({
            offer_id: `as-comp-${i}`,
            price_input_per_1m: c.input,
            price_output_per_1m: c.output,
            healthy: c.healthy ?? true,
            available: c.available ?? true,
        })),
    ];
    return {
        model: "llama-3.3-70b",
        offers,
        direct_price: {input_per_1m: directIn, output_per_1m: directOut},
    };
}

/**
 * Mirror of pricer.ts's `antseedMarketToBook` — maps an AntSeed market into the
 * internal OfferBook plan() consumes. Kept here so the test exercises the same
 * mapping shape the channel relies on. (pricer.ts isn't import-safe under `npm test`
 * — it pulls in env-bound modules — so the mapper is mirrored, exactly as the
 * carpe-diem channel mapping is implicitly covered in pricer.test.ts.)
 */
function antseedMarketToBook(market: AntseedMarket): OfferBook {
    return {
        model: market.model,
        offers: market.offers.map((e) => ({
            offer_id: e.offer_id,
            effective_input_per_1m: e.price_input_per_1m ?? null,
            effective_output_per_1m: e.price_output_per_1m ?? null,
            available: e.available ?? null,
            healthy: e.healthy ?? null,
            volume_24h_usd: e.volume_24h_usd ?? null,
        })),
        direct_price: market.direct_price
            ? {
                input_per_1m: market.direct_price.input_per_1m ?? null,
                output_per_1m: market.direct_price.output_per_1m ?? null,
            }
            : undefined,
    };
}

// ─── antseedConfigured() — channel opt-in gate ─────────────────────────────────

describe("antseedConfigured()", () => {
    const original = process.env.ANTSEED_BASE_URL;
    afterEach(() => {
        if (original === undefined) delete process.env.ANTSEED_BASE_URL;
        else process.env.ANTSEED_BASE_URL = original;
    });

    test("false when ANTSEED_BASE_URL is unset", () => {
        delete process.env.ANTSEED_BASE_URL;
        assert.equal(antseedConfigured(), false);
    });

    test("true when ANTSEED_BASE_URL is set", () => {
        process.env.ANTSEED_BASE_URL = "http://localhost:8377";
        assert.equal(antseedConfigured(), true);
    });
});

// ─── Verified on-chain constants (from github.com/AntSeed/antseed) ─────────────

describe("AntSeed on-chain constants (VERIFIED 2026-06-06)", () => {
    const isAddr = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a);

    test("all contract addresses are well-formed", () => {
        for (const key of ["usdc", "deposits", "channels", "staking", "identityRegistry", "ants", "stats"] as const) {
            assert.ok(isAddr(ANTSEED_CONTRACTS[key]), `${key} (${ANTSEED_CONTRACTS[key]}) is a valid address`);
        }
    });

    test("settles on Base mainnet (chainId 8453)", () => {
        assert.equal(ANTSEED_CONTRACTS.chainId, 8453);
    });

    test("USDC address matches canonical Base USDC", () => {
        assert.equal(ANTSEED_CONTRACTS.usdc.toLowerCase(), "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913");
    });

    test("deploy block is a positive bigint (event-scan floor)", () => {
        assert.equal(typeof ANTSEED_CONTRACTS.deployBlock, "bigint");
        assert.ok(ANTSEED_CONTRACTS.deployBlock > 0n);
    });

    test("protocol platform fee is 2% (200 bps) and within the on-chain cap", () => {
        assert.equal(ANTSEED_PLATFORM_FEE_BPS, 200);
        assert.ok(ANTSEED_PLATFORM_FEE_BPS >= 0 && ANTSEED_PLATFORM_FEE_BPS <= 1000);
    });

    test("min seller stake is 10 USDC (6 decimals)", () => {
        assert.equal(ANTSEED_MIN_SELLER_STAKE_USDC, 10_000_000n);
    });

    test("api-proxy upstream points at Venice's public inference API", () => {
        assert.equal(ANTSEED_UPSTREAM_BASE_URL, "https://api.venice.ai/api/v1");
    });
});

// ─── Verified EIP-712 voucher definitions ──────────────────────────────────────

describe("AntSeed EIP-712 vouchers (VERIFIED from AntseedChannels.sol)", () => {
    test("channels domain matches the deployed AntseedChannels contract", () => {
        const d = ANTSEED_EIP712.channelsDomain;
        assert.equal(d.name, "AntseedChannels");
        assert.equal(d.version, "1");
        assert.equal(d.chainId, 8453);
        assert.equal(d.verifyingContract, ANTSEED_CONTRACTS.channels);
    });

    test("SpendingAuth struct fields + types are exact", () => {
        assert.deepEqual(ANTSEED_EIP712.types.SpendingAuth, [
            {name: "channelId", type: "bytes32"},
            {name: "cumulativeAmount", type: "uint256"},
            {name: "metadataHash", type: "bytes32"},
        ]);
    });

    test("ReserveAuth struct fields + types are exact", () => {
        assert.deepEqual(ANTSEED_EIP712.types.ReserveAuth, [
            {name: "channelId", type: "bytes32"},
            {name: "maxAmount", type: "uint128"},
            {name: "deadline", type: "uint256"},
        ]);
    });
});

// ─── AntSeed channel pricing (market → book → plan via pricer-core) ─────────────

describe("AntSeed channel pricing", () => {
    test("maps a market and patches when our price is too high", () => {
        const book = antseedMarketToBook(makeMarket([{input: 2.0, output: 4.0}]));
        const result = plan(makeOffer(), book, DEFAULT_CONFIG);
        assert.equal(result.kind, "patch");
    });

    test("skips when no healthy competitor", () => {
        const book = antseedMarketToBook(makeMarket([{input: 1.0, output: 2.0, healthy: false}]));
        const result = plan(makeOffer(), book, DEFAULT_CONFIG);
        assert.equal(result.kind, "skip");
        assert.match(result.reason, /no healthy competitor/);
    });

    test("skips when all competitors unavailable", () => {
        const book = antseedMarketToBook(makeMarket([{input: 1.0, output: 2.0, available: false}]));
        const result = plan(makeOffer(), book, DEFAULT_CONFIG);
        assert.equal(result.kind, "skip");
    });

    test("applies the floor when undercutting would go too low", () => {
        const book = antseedMarketToBook(makeMarket([{input: 0.01, output: 0.02}], 5.0, 10.0));
        const result = plan(makeOffer(), book, DEFAULT_CONFIG);
        assert.equal(result.kind, "patch");
        if (result.kind === "patch") {
            assert.ok(result.targetIn >= 5.0 * 0.25 - 1e-4);
            assert.equal(result.floorWasHit, true);
        }
    });

    test("undercuts the P25 reference by the configured fraction", () => {
        // Single competitor at 2.0, direct 3.0 → floor 0.75 doesn't bind; target = 2.0 * 0.95
        const book = antseedMarketToBook(makeMarket([{input: 2.0, output: 4.0}], 3.0, 6.0));
        const result = plan(makeOffer(), book, DEFAULT_CONFIG);
        assert.equal(result.kind, "patch");
        if (result.kind === "patch") {
            assert.ok(Math.abs(result.targetIn - 1.9) < 1e-3);
        }
    });

    test("P25 of 8 competitors lands on the 2nd-cheapest", () => {
        const market = makeMarket([1, 2, 3, 4, 5, 6, 7, 8].map((i) => ({input: i, output: i * 2})));
        const ref = computeReference(antseedMarketToBook(market), OUR_ID, 0.25);
        assert.ok(ref !== null);
        assert.equal(ref.inRef, 2.0);
    });

    test("sybil-resistant: 3 sybils + 9 legit, P25 index = 2", () => {
        const market = makeMarket([
            ...Array(3).fill({input: 0.01, output: 0.02}),
            ...Array(9).fill({input: 3.0, output: 6.0}),
        ], 5.0, 10.0);
        const ref = computeReference(antseedMarketToBook(market), OUR_ID, 0.25);
        assert.ok(ref !== null);
        assert.equal(ref.healthyCount, 12);
        assert.ok(ref.inRef <= 0.01 + 1e-4);
    });

    test("skips within the churn band when already at target", () => {
        // Reference 3.0 → target 2.85; already priced there → no patch.
        const book = antseedMarketToBook(makeMarket([{input: 3.0, output: 6.0}]));
        const offer = makeOffer({price_input_per_1m: 2.85, price_output_per_1m: 5.7});
        const result = plan(offer, book, DEFAULT_CONFIG);
        assert.equal(result.kind, "skip");
        assert.match(result.reason, /churn/);
    });

    test("excludes our own offer from the reference set", () => {
        // Only entry is our own → no competitor → skip.
        const market: AntseedMarket = {
            model: "llama-3.3-70b",
            offers: [{offer_id: OUR_ID, price_input_per_1m: 1.0, price_output_per_1m: 2.0, healthy: true, available: true}],
            direct_price: {input_per_1m: 5.0, output_per_1m: 10.0},
        };
        const ref = computeReference(antseedMarketToBook(market), OUR_ID, 0.25);
        assert.equal(ref, null);
    });

    test("priced independently of other channels (AntSeed-only scenario)", () => {
        // AntSeed has a healthy market → patches, regardless of any other channel's state.
        const book = antseedMarketToBook(makeMarket([{input: 4.0, output: 8.0}], 3.0, 6.0));
        const result = plan(makeOffer(), book, DEFAULT_CONFIG);
        assert.equal(result.kind, "patch");
    });
});
