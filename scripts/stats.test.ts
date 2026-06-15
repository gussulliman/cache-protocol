/**
 * Stats feed tests — store (lib/stats-store.ts) + server (lib/stats-server.ts).
 *
 * The feed contract is defined by web/lib/stats.ts (PricerDecision /
 * ActiveOffer / StatsFeedDocument). These tests pin the wire shape
 * field-for-field so backend drift can't silently blank the dashboard tables.
 *
 * Everything runs offline: stores write to mkdtemp dirs, the server is
 * exercised via Hono's app.request() (no listener, no ports).
 *
 * Run:  node --test --import tsx/esm stats.test.ts
 */
import {test, describe} from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, readFileSync, writeFileSync, existsSync, appendFileSync} from "fs";
import {tmpdir} from "os";
import {join} from "path";
import {
    MAX_DECISIONS,
    appendDecisions,
    buildOfferRow,
    cheapestHealthyInput,
    readDecisions,
    readOffersSnapshot,
    signedChangeFrac,
    writeOffersSnapshot,
    type ActiveOfferRow,
    type PricerDecisionRow,
} from "./lib/stats-store.js";
import {buildStatsApp, startStatsServer} from "./lib/stats-server.js";
import type {OfferBook} from "./lib/pricer-core.js";

// ─── Fixtures ─────────────────────────────────────────────────────────────────

function freshDir(): string {
    return mkdtempSync(join(tmpdir(), "cache-stats-"));
}

function makeDecision(i: number, overrides: Partial<PricerDecisionRow> = {}): PricerDecisionRow {
    return {
        timestamp: 1_700_000_000 + i,
        model: `model-${i}`,
        channel: "surplus",
        targetInput: 2.5,
        referenceP25: 2.63,
        p25Count: 4,
        floorHit: false,
        changeFrac: -0.03,
        ...overrides,
    };
}

function makeOfferRow(overrides: Partial<ActiveOfferRow> = {}): ActiveOfferRow {
    return {
        model: "llama-3.3-70b",
        channel: "surplus",
        ourPrice: 2.5,
        cheapestHealthy: 2.4,
        ourRank: 2,
        volume24hUsd: 1234,
        ...overrides,
    };
}

const OUR_ID = "our-offer";

function makeBook(overrides: Partial<OfferBook> = {}): OfferBook {
    return {
        model: "llama-3.3-70b",
        offers: [
            {offer_id: OUR_ID, rank: 3, effective_input_per_1m: 2.5, effective_output_per_1m: 5, healthy: true, available: true},
            {offer_id: "comp-cheap", effective_input_per_1m: 2.0, effective_output_per_1m: 4, healthy: true, available: true},
            {offer_id: "comp-mid", effective_input_per_1m: 2.4, effective_output_per_1m: 4.8, healthy: true, available: true},
            {offer_id: "comp-unhealthy", effective_input_per_1m: 0.5, effective_output_per_1m: 1, healthy: false, available: true},
            {offer_id: "comp-unavailable", effective_input_per_1m: 0.6, effective_output_per_1m: 1.2, healthy: true, available: false},
            {offer_id: "comp-nullprice", effective_input_per_1m: null, effective_output_per_1m: null, healthy: true, available: true},
        ],
        direct_price: {input_per_1m: 10, output_per_1m: 20},
        volume_24h: 5678,
        ...overrides,
    };
}

// ─── Store: decisions log ─────────────────────────────────────────────────────

describe("stats-store decisions", () => {
    test("append + read round-trips, newest first", () => {
        const dir = freshDir();
        appendDecisions([makeDecision(1), makeDecision(2)], dir);
        appendDecisions([makeDecision(3)], dir);

        const rows = readDecisions(100, dir);
        assert.equal(rows.length, 3);
        assert.deepEqual(rows.map((r) => r.model), ["model-3", "model-2", "model-1"]);
        // Full row fidelity, not just ordering.
        assert.deepEqual(rows[2], makeDecision(1));
    });

    test("read respects the limit", () => {
        const dir = freshDir();
        appendDecisions([makeDecision(1), makeDecision(2), makeDecision(3)], dir);
        const rows = readDecisions(2, dir);
        assert.equal(rows.length, 2);
        assert.equal(rows[0].model, "model-3"); // newest still first
    });

    test("rotates to the newest MAX_DECISIONS rows", () => {
        const dir = freshDir();
        const first = Array.from({length: MAX_DECISIONS - 50}, (_, i) => makeDecision(i));
        appendDecisions(first, dir);
        const second = Array.from({length: 100}, (_, i) => makeDecision(1000 + i));
        appendDecisions(second, dir);

        const raw = readFileSync(join(dir, "decisions.jsonl"), "utf8").trim().split("\n");
        assert.equal(raw.length, MAX_DECISIONS);

        const rows = readDecisions(MAX_DECISIONS, dir);
        assert.equal(rows.length, MAX_DECISIONS);
        assert.equal(rows[0].model, "model-1099"); // newest survived
        assert.equal(rows[rows.length - 1].model, "model-50"); // oldest 50 dropped
    });

    test("skips corrupt lines (crash-truncated appends)", () => {
        const dir = freshDir();
        appendDecisions([makeDecision(1)], dir);
        appendFileSync(join(dir, "decisions.jsonl"), '{"timestamp": 17000\n'); // truncated
        appendFileSync(join(dir, "decisions.jsonl"), JSON.stringify({nonsense: true}) + "\n"); // unrenderable
        appendDecisions([makeDecision(2)], dir);

        const rows = readDecisions(100, dir);
        assert.deepEqual(rows.map((r) => r.model), ["model-2", "model-1"]);
    });

    test("missing dir/file reads as empty, empty append is a no-op", () => {
        const dir = freshDir();
        assert.deepEqual(readDecisions(100, dir), []);
        appendDecisions([], dir);
        assert.equal(existsSync(join(dir, "decisions.jsonl")), false);
    });
});

// ─── Store: offers snapshot ───────────────────────────────────────────────────

describe("stats-store offers snapshot", () => {
    test("write + read round-trips with a seconds generatedAt", () => {
        const dir = freshDir();
        const before = Math.floor(Date.now() / 1000);
        writeOffersSnapshot([makeOfferRow(), makeOfferRow({channel: "antseed", ourRank: null})], dir);
        const snap = readOffersSnapshot(dir);

        assert.ok(snap);
        assert.equal(snap.offers.length, 2);
        assert.deepEqual(snap.offers[0], makeOfferRow());
        assert.ok(snap.generatedAt >= before && snap.generatedAt <= before + 5);
    });

    test("overwrites (full replacement, not append)", () => {
        const dir = freshDir();
        writeOffersSnapshot([makeOfferRow(), makeOfferRow({model: "other"})], dir);
        writeOffersSnapshot([makeOfferRow({model: "only-one"})], dir);
        const snap = readOffersSnapshot(dir);
        assert.equal(snap?.offers.length, 1);
        assert.equal(snap?.offers[0].model, "only-one");
    });

    test("missing or malformed snapshot reads as null", () => {
        const dir = freshDir();
        assert.equal(readOffersSnapshot(dir), null);
        writeFileSync(join(dir, "offers.json"), "{not json");
        assert.equal(readOffersSnapshot(dir), null);
        writeFileSync(join(dir, "offers.json"), JSON.stringify({generatedAt: 1, offers: "nope"}));
        assert.equal(readOffersSnapshot(dir), null);
    });
});

// ─── Row-construction helpers ─────────────────────────────────────────────────

describe("stats-store row helpers", () => {
    test("signedChangeFrac: signed, 0 for fresh listings", () => {
        assert.equal(signedChangeFrac(2.0, 1.9), (1.9 - 2.0) / 2.0);
        assert.ok(signedChangeFrac(2.0, 1.9) < 0); // price drop is negative
        assert.ok(signedChangeFrac(2.0, 2.2) > 0); // price rise is positive
        assert.equal(signedChangeFrac(undefined, 2.0), 0);
        assert.equal(signedChangeFrac(null, 2.0), 0);
        assert.equal(signedChangeFrac(0, 2.0), 0);
    });

    test("cheapestHealthyInput excludes us + unhealthy/unavailable/unpriced", () => {
        // comp-unhealthy (0.5) and comp-unavailable (0.6) are cheaper but excluded;
        // comp-cheap (2.0) is the cheapest eligible competitor.
        assert.equal(cheapestHealthyInput(makeBook(), OUR_ID), 2.0);
    });

    test("cheapestHealthyInput → null when no eligible competitor", () => {
        const book = makeBook({
            offers: [{offer_id: OUR_ID, effective_input_per_1m: 2.5, effective_output_per_1m: 5, healthy: true, available: true}],
        });
        assert.equal(cheapestHealthyInput(book, OUR_ID), null);
    });

    test("buildOfferRow maps book fields (rank, volume, cheapest)", () => {
        const row = buildOfferRow({model: "llama-3.3-70b", channel: "surplus", ourOfferId: OUR_ID, ourPrice: 2.5, book: makeBook()});
        assert.deepEqual(row, {
            model: "llama-3.3-70b",
            channel: "surplus",
            ourPrice: 2.5,
            cheapestHealthy: 2.0,
            ourRank: 3,
            volume24hUsd: 5678,
        });
    });

    test("buildOfferRow degrades to nulls without a book, drops row without our price", () => {
        const row = buildOfferRow({model: "m", channel: "antseed", ourOfferId: OUR_ID, ourPrice: 1.0, book: null});
        assert.deepEqual(row, {model: "m", channel: "antseed", ourPrice: 1.0, cheapestHealthy: null, ourRank: null, volume24hUsd: null});
        assert.equal(buildOfferRow({model: "m", channel: "surplus", ourOfferId: OUR_ID, ourPrice: undefined, book: makeBook()}), null);
    });

    test("buildOfferRow: missing rank / volume on the book → nulls", () => {
        const book = makeBook({volume_24h: null});
        book.offers[0] = {...book.offers[0], rank: undefined};
        const row = buildOfferRow({model: "m", channel: "surplus", ourOfferId: OUR_ID, ourPrice: 2.5, book});
        assert.equal(row?.ourRank, null);
        assert.equal(row?.volume24hUsd, null);
    });
});

// ─── Server: /stats.json + /health ────────────────────────────────────────────

describe("stats-server", () => {
    test("GET /health → 200 ok", async () => {
        const app = buildStatsApp(freshDir());
        const res = await app.request("/health");
        assert.equal(res.status, 200);
        assert.equal(await res.text(), "ok");
    });

    test("GET /stats.json serves the dashboard contract shape + headers", async () => {
        const dir = freshDir();
        appendDecisions([makeDecision(1), makeDecision(2, {channel: "antseed", floorHit: true})], dir);
        writeOffersSnapshot([makeOfferRow()], dir);

        const app = buildStatsApp(dir);
        const res = await app.request("/stats.json");
        assert.equal(res.status, 200);
        assert.equal(res.headers.get("access-control-allow-origin"), "*");
        assert.equal(res.headers.get("cache-control"), "public, max-age=60");
        assert.match(res.headers.get("content-type") ?? "", /application\/json/);

        const body = await res.json();
        assert.equal(typeof body.generatedAt, "number");
        assert.ok(body.generatedAt > 1_700_000_000); // seconds, not millis
        assert.ok(body.generatedAt < 10_000_000_000);

        // Decisions: newest first, exact field set from web/lib/stats.ts.
        assert.equal(body.decisions.length, 2);
        assert.deepEqual(body.decisions[0], makeDecision(2, {channel: "antseed", floorHit: true}));
        assert.deepEqual(
            Object.keys(body.decisions[0]).sort(),
            ["changeFrac", "channel", "floorHit", "model", "p25Count", "referenceP25", "targetInput", "timestamp"],
        );

        // Offers: exact field set from web/lib/stats.ts.
        assert.equal(body.offers.length, 1);
        assert.deepEqual(
            Object.keys(body.offers[0]).sort(),
            ["channel", "cheapestHealthy", "model", "ourPrice", "ourRank", "volume24hUsd"],
        );
    });

    test("GET /stats.json caps decisions at 100 newest", async () => {
        const dir = freshDir();
        appendDecisions(Array.from({length: 120}, (_, i) => makeDecision(i)), dir);
        const app = buildStatsApp(dir);
        const body = await (await app.request("/stats.json")).json();
        assert.equal(body.decisions.length, 100);
        assert.equal(body.decisions[0].model, "model-119");
        assert.equal(body.decisions[99].model, "model-20");
    });

    test("GET /stats.json on an empty store → live feed with empty arrays", async () => {
        const app = buildStatsApp(freshDir());
        const res = await app.request("/stats.json");
        assert.equal(res.status, 200); // 200-with-empty = dashboard's "live, zero rows"
        const body = await res.json();
        assert.deepEqual(body.decisions, []);
        assert.deepEqual(body.offers, []);
        assert.equal(typeof body.generatedAt, "number");
    });

    test("reads happen per-request (pricer writes land without restart)", async () => {
        const dir = freshDir();
        const app = buildStatsApp(dir);
        let body = await (await app.request("/stats.json")).json();
        assert.equal(body.decisions.length, 0);

        appendDecisions([makeDecision(7)], dir); // pricer tick after server start
        body = await (await app.request("/stats.json")).json();
        assert.equal(body.decisions.length, 1);
        assert.equal(body.decisions[0].model, "model-7");
    });

    test("unknown path → 404", async () => {
        const app = buildStatsApp(freshDir());
        assert.equal((await app.request("/nope")).status, 404);
    });

    test("startStatsServer boots a real listener (ephemeral port, real HTTP)", async () => {
        const dir = freshDir();
        appendDecisions([makeDecision(42)], dir);
        writeOffersSnapshot([makeOfferRow()], dir);
        process.env.STATS_DIR = dir; // startStatsServer serves the default-resolved dir
        let server: ReturnType<typeof startStatsServer>;
        try {
            const port = await new Promise<number>((resolve, reject) => {
                const t = setTimeout(() => reject(new Error("listen timeout")), 5000);
                server = startStatsServer(0, (p) => {
                    clearTimeout(t);
                    resolve(p);
                });
                if (!server) reject(new Error("server did not start"));
            });

            const res = await fetch(`http://127.0.0.1:${port}/stats.json`);
            assert.equal(res.status, 200);
            assert.equal(res.headers.get("access-control-allow-origin"), "*");
            assert.equal(res.headers.get("cache-control"), "public, max-age=60");
            const body = await res.json();
            assert.equal(body.decisions.length, 1);
            assert.equal(body.decisions[0].model, "model-42");
            assert.equal(body.offers.length, 1);

            const health = await fetch(`http://127.0.0.1:${port}/health`);
            assert.equal(health.status, 200);
            assert.equal(await health.text(), "ok");
        } finally {
            delete process.env.STATS_DIR;
            server?.close();
        }
    });
});
