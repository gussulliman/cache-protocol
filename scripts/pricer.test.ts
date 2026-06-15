/**
 * Multi-channel pricer unit tests — node:test (built-in, no extra deps).
 *
 * Tests the core pricing logic in lib/pricer-core.ts:
 *   - computeReference() — P25 reference extraction
 *   - plan() — pricing plan decisions (patch / skip, floor, churn)
 *
 * Also covers per-channel pricing scenarios. Each channel is priced in its own
 * independent loop — there is NO cross-channel allocation/routing logic, so these
 * assert that one channel being up/down/cheaper does not affect the other's plan:
 *   - Surplus only (carpe-diem down)
 *   - carpe-diem only (Surplus down)
 *   - Both up, Surplus cheaper (priced independently)
 *   - Both up, carpe-diem cheaper (priced independently)
 *   - Both up, ~equal prices (priced independently)
 *   - Sybil attack (many cheap offers below P25)
 *   - Floor hit scenario
 *   - Churn band (no patch needed)
 *
 * Run:  node --test --import tsx/esm pricer.test.ts
 * (or add to package.json scripts.test)
 */

import {test, describe} from "node:test";
import assert from "node:assert/strict";
import {computeReference, plan, round, pctChange, type OfferBook, type OurOffer, type PricerConfig} from "./lib/pricer-core.js";

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const OUR_ID = "our-offer";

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

/**
 * Build a book. The first offer is always our own (offer_id = OUR_ID).
 * competitors are external offers we're pricing against.
 * directIn/directOut = Venice's own price (used for floor computation).
 */
function makeBook(
    competitors: Array<{input: number; output: number; healthy?: boolean; available?: boolean}>,
    directIn = 5.0,
    directOut = 10.0,
    ourId = OUR_ID,
): OfferBook {
    return {
        model: "llama-3.3-70b",
        offers: [
            {offer_id: ourId, effective_input_per_1m: 5.0, effective_output_per_1m: 10.0, healthy: true, available: true},
            ...competitors.map((c, i) => ({
                offer_id: `comp-${i}`,
                effective_input_per_1m: c.input,
                effective_output_per_1m: c.output,
                healthy: c.healthy ?? true,
                available: c.available ?? true,
            })),
        ],
        direct_price: {input_per_1m: directIn, output_per_1m: directOut},
    };
}

// ─── computeReference tests ───────────────────────────────────────────────────

describe("computeReference", () => {
    test("returns null when no healthy competitors", () => {
        const book = makeBook([{input: 1.0, output: 2.0, healthy: false}]);
        assert.equal(computeReference(book, "our-offer", 0.25), null);
    });

    test("returns null when all competitors unavailable", () => {
        const book = makeBook([{input: 1.0, output: 2.0, available: false}]);
        assert.equal(computeReference(book, "our-offer", 0.25), null);
    });

    test("excludes our own offer from reference", () => {
        // Only competitor is exactly our offer replicated — excluding us leaves nothing
        const book: OfferBook = {
            model: "test",
            offers: [{offer_id: "our-offer", effective_input_per_1m: 1.0, effective_output_per_1m: 2.0, healthy: true, available: true}],
            direct_price: {input_per_1m: 5.0, output_per_1m: 10.0},
        };
        assert.equal(computeReference(book, "our-offer", 0.25), null);
    });

    test("P25 of 4 competitors = index 0 (1st cheapest)", () => {
        const book = makeBook([
            {input: 1.0, output: 2.0},
            {input: 2.0, output: 4.0},
            {input: 3.0, output: 6.0},
            {input: 4.0, output: 8.0},
        ]);
        const ref = computeReference(book, "our-offer", 0.25);
        assert.ok(ref !== null);
        // P25 of 4 = ceil(4*0.25)-1 = ceil(1)-1 = 0 → index 0 = 1.0
        assert.equal(ref.inRef, 1.0);
    });

    test("P25 of 8 competitors = index 1 (2nd cheapest)", () => {
        const book = makeBook([1, 2, 3, 4, 5, 6, 7, 8].map((i) => ({input: i, output: i * 2})));
        const ref = computeReference(book, "our-offer", 0.25);
        assert.ok(ref !== null);
        // P25 of 8 = ceil(8*0.25)-1 = ceil(2)-1 = 1 → index 1 = 2.0
        assert.equal(ref.inRef, 2.0);
    });

    test("healthyCount reflects only healthy+available competitors", () => {
        const book = makeBook([
            {input: 1.0, output: 2.0},
            {input: 2.0, output: 4.0, healthy: false},
            {input: 3.0, output: 6.0, available: false},
        ]);
        const ref = computeReference(book, "our-offer", 0.25);
        assert.ok(ref !== null);
        assert.equal(ref.healthyCount, 1);
    });

    test("cheapestIn and cheapestOut reflect the absolute cheapest", () => {
        const book = makeBook([{input: 3.0, output: 6.0}, {input: 1.0, output: 2.0}, {input: 2.0, output: 4.0}]);
        const ref = computeReference(book, "our-offer", 0.25);
        assert.ok(ref !== null);
        assert.equal(ref.cheapestIn, 1.0);
        assert.equal(ref.cheapestOut, 2.0);
    });
});

// ─── plan() tests ─────────────────────────────────────────────────────────────

describe("plan()", () => {
    test("skips when no healthy competitors", () => {
        const offer = makeOffer();
        const book = makeBook([{input: 1.0, output: 2.0, healthy: false}]);
        const result = plan(offer, book, DEFAULT_CONFIG);
        assert.equal(result.kind, "skip");
        assert.match(result.reason, /no healthy competitor/);
    });

    test("skips when direct price is missing", () => {
        const offer = makeOffer();
        const book: OfferBook = {
            model: "test",
            offers: [{offer_id: "comp-0", effective_input_per_1m: 2.0, effective_output_per_1m: 4.0, healthy: true, available: true}],
            direct_price: {},
        };
        const result = plan(offer, book, DEFAULT_CONFIG);
        assert.equal(result.kind, "skip");
        assert.match(result.reason, /direct price/);
    });

    test("skips within churn band", () => {
        // Reference = 3.0, undercutFrac = 0.05 → candidateIn = 2.85
        // Floor = directIn * 0.25 = 5.0 * 0.25 = 1.25 → floor doesn't kick in
        // targetIn = 2.85. If current price is already 2.85, change = 0 → skip
        const target = round(3.0 * 0.95); // = 2.85
        const offer = makeOffer({price_input_per_1m: target, price_output_per_1m: round(6.0 * 0.95)});
        const book = makeBook([{input: 3.0, output: 6.0}]);
        const result = plan(offer, book, DEFAULT_CONFIG);
        assert.equal(result.kind, "skip");
        assert.match(result.reason, /churn/);
    });

    test("patches when price is too high", () => {
        // Offer at 5.0, competitor at 2.0 → target 1.9 < 5.0, so patch
        const offer = makeOffer();
        const book = makeBook([{input: 2.0, output: 4.0}]);
        const result = plan(offer, book, DEFAULT_CONFIG);
        assert.equal(result.kind, "patch");
    });

    test("floor is applied when undercutting would go too low", () => {
        // Very cheap competitor — undercutting would go below floor (25% of direct)
        const book = makeBook([{input: 0.01, output: 0.02}], 5.0, 10.0);
        const result = plan(makeOffer(), book, DEFAULT_CONFIG);
        assert.equal(result.kind, "patch");
        if (result.kind === "patch") {
            // Floor = direct * 0.25 = 5.0 * 0.25 = 1.25
            assert.ok(result.targetIn >= 5.0 * 0.25 - 0.0001);
            assert.equal(result.floorWasHit, true);
        }
    });

    test("does not hit floor with normal pricing", () => {
        // Competitor at 3.0, direct at 5.0 → target 2.85 > floor 1.25 → no floor
        const book = makeBook([{input: 3.0, output: 6.0}], 5.0, 10.0);
        const result = plan(makeOffer(), book, DEFAULT_CONFIG);
        assert.equal(result.kind, "patch");
        if (result.kind === "patch") {
            assert.equal(result.floorWasHit, false);
        }
    });

    test("sybil attack: P25 from 3 sybils + 9 legit = index 2", () => {
        // 3 sybil offers at $0.01, 9 legit offers at $3.00
        // P25 of 12 = ceil(12*0.25)-1 = ceil(3)-1 = 2 → index 2 (3rd cheapest)
        // 3 sybils = 25%, so P25 just barely hits the sybil boundary
        const book = makeBook([
            ...Array(3).fill({input: 0.01, output: 0.02}),
            ...Array(9).fill({input: 3.0, output: 6.0}),
        ], 5.0, 10.0);
        const ref = computeReference(book, OUR_ID, 0.25);
        assert.ok(ref !== null);
        assert.equal(ref.healthyCount, 12);
        // With exactly 25% sybils, P25 index = 2, which lands on a sybil offer
        assert.ok(ref.inRef <= 0.01 + 0.0001);
    });

    test("target undercuts reference by the configured fraction", () => {
        // Competitor at 2.0, direct = 3.0 → floor = 3.0*0.25 = 0.75 (below candidate 1.9)
        // So floor doesn't kick in; target = ref * (1 - undercutFrac) = 2.0 * 0.95 = 1.9
        const book = makeBook([{input: 2.0, output: 4.0}], 3.0, 6.0);
        const result = plan(makeOffer(), book, DEFAULT_CONFIG);
        assert.equal(result.kind, "patch");
        if (result.kind === "patch") {
            assert.ok(Math.abs(result.targetIn - 1.9) < 0.001);
        }
    });

    test("fromIn / fromOut reflect the current offer price", () => {
        const offer = makeOffer({price_input_per_1m: 5.0, price_output_per_1m: 10.0});
        const book = makeBook([{input: 2.0, output: 4.0}], 3.0, 6.0);
        const result = plan(offer, book, DEFAULT_CONFIG);
        assert.equal(result.kind, "patch");
        if (result.kind === "patch") {
            assert.equal(result.fromIn, 5.0);
            assert.equal(result.fromOut, 10.0);
        }
    });
});

// ─── Per-channel independent pricing scenarios ───────────────────────────────
// No cross-channel allocation/routing: each channel is priced in its own loop.

describe("per-channel independent pricing scenarios", () => {
    // Both channels use the same offer id (OUR_ID) — each channel's book
    // is self-consistent with its own offer included.
    const SURPLUS_OFFER = makeOffer();
    const CD_OFFER = makeOffer();

    test("Surplus channel down (no offers) — carpe-diem runs independently", () => {
        // Surplus returns no offers — pricer skips Surplus
        // carpe-diem runs and patches normally. Use low direct so floor doesn't dominate.
        const cdBook = makeBook([{input: 2.0, output: 4.0}], 3.0, 6.0);
        const result = plan(CD_OFFER, cdBook, DEFAULT_CONFIG);
        assert.equal(result.kind, "patch");
    });

    test("carpe-diem down (CARPE_DIEM_BASE_URL unset) — Surplus runs independently", () => {
        const surplusBook = makeBook([{input: 2.0, output: 4.0}], 3.0, 6.0);
        const result = plan(SURPLUS_OFFER, surplusBook, DEFAULT_CONFIG);
        assert.equal(result.kind, "patch");
    });

    test("both channels up, Surplus market cheaper", () => {
        // Surplus reference = 2.0 → target ≈ 1.9
        // carpe-diem reference = 4.0 → target ≈ 3.8
        // direct=3.0 → floor=0.75, which doesn't interfere
        const surplusBook = makeBook([{input: 2.0, output: 4.0}], 3.0, 6.0);
        const cdBook = makeBook([{input: 4.0, output: 8.0}], 3.0, 6.0);
        const surplusResult = plan(SURPLUS_OFFER, surplusBook, DEFAULT_CONFIG);
        const cdResult = plan(CD_OFFER, cdBook, DEFAULT_CONFIG);
        assert.equal(surplusResult.kind, "patch");
        assert.equal(cdResult.kind, "patch");
        if (surplusResult.kind === "patch" && cdResult.kind === "patch") {
            assert.ok(surplusResult.targetIn < cdResult.targetIn);
        }
    });

    test("both channels up, carpe-diem market cheaper", () => {
        const surplusBook = makeBook([{input: 4.0, output: 8.0}], 3.0, 6.0);
        const cdBook = makeBook([{input: 2.0, output: 4.0}], 3.0, 6.0);
        const surplusResult = plan(SURPLUS_OFFER, surplusBook, DEFAULT_CONFIG);
        const cdResult = plan(CD_OFFER, cdBook, DEFAULT_CONFIG);
        assert.equal(surplusResult.kind, "patch");
        assert.equal(cdResult.kind, "patch");
        if (surplusResult.kind === "patch" && cdResult.kind === "patch") {
            assert.ok(cdResult.targetIn < surplusResult.targetIn);
        }
    });

    test("both channels up, prices ~equal — both patch independently", () => {
        const surplusBook = makeBook([{input: 2.0, output: 4.0}], 3.0, 6.0);
        const cdBook = makeBook([{input: 2.05, output: 4.1}], 3.0, 6.0);
        const surplusResult = plan(SURPLUS_OFFER, surplusBook, DEFAULT_CONFIG);
        const cdResult = plan(CD_OFFER, cdBook, DEFAULT_CONFIG);
        assert.equal(surplusResult.kind, "patch");
        assert.equal(cdResult.kind, "patch");
    });

    test("one channel has no competitors for model — channel skips that model", () => {
        // Surplus: one healthy competitor → patches
        const surplusBook = makeBook([{input: 2.0, output: 4.0}], 100.0, 200.0);
        // carpe-diem: only competitor is unhealthy → skips
        const cdBookNoCompetitors: OfferBook = {
            model: "llama-3.3-70b",
            offers: [
                {offer_id: OUR_ID, effective_input_per_1m: 5.0, effective_output_per_1m: 10.0, healthy: true, available: true},
                {offer_id: "comp-0", effective_input_per_1m: 2.0, effective_output_per_1m: 4.0, healthy: false, available: true},
            ],
            direct_price: {input_per_1m: 100.0, output_per_1m: 200.0},
        };
        const surplusResult = plan(SURPLUS_OFFER, surplusBook, DEFAULT_CONFIG);
        const cdResult = plan(CD_OFFER, cdBookNoCompetitors, DEFAULT_CONFIG);
        assert.equal(surplusResult.kind, "patch");
        assert.equal(cdResult.kind, "skip");
    });
});

// ─── round() utility ──────────────────────────────────────────────────────────

describe("round()", () => {
    test("rounds to 6 significant digits", () => {
        assert.equal(round(2.22300000001), 2.223);
        assert.equal(round(0.000012345678), 0.0000123457);
    });

    test("handles zero and negative gracefully", () => {
        assert.equal(round(0), 0);
        assert.equal(round(-1), -1);
    });

    test("handles NaN gracefully", () => {
        assert.equal(round(NaN), NaN);
    });
});

// ─── pctChange() utility ───────────────────────────────────────────────────────

describe("pctChange()", () => {
    test("returns correct fraction", () => {
        assert.ok(Math.abs(pctChange(1.0, 1.05) - 0.05) < 1e-10);
    });

    test("returns Infinity when from is 0 or undefined", () => {
        assert.equal(pctChange(0, 1.0), Infinity);
        assert.equal(pctChange(undefined, 1.0), Infinity);
        assert.equal(pctChange(null, 1.0), Infinity);
    });
});
