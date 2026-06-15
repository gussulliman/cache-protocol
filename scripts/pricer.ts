/**
 * Dynamic pricer — runs hourly under cron.ts.
 *
 * Per-channel loop runner — Surplus, AntSeed, and (shelved) carpe-diem priced
 * independently each tick; no cross-channel allocation logic yet. This is NOT a router: it runs the
 * same P25 pricing algorithm over each configured channel in its own loop. There
 * is no credit split or yield-based allocation between channels — channels pay in
 * different tokens (USDC vs DIEM) and are priced autonomously.
 *
 * For each channel + model, fetches the per-model offer book, filters to healthy +
 * available competitors, and computes a target price that undercuts the configured
 * percentile of the healthy market. Then PATCHes the offer's price fields.
 *
 * Why a percentile rather than the single cheapest offer?
 *
 *   In the v0.0 pricer we computed target = best_competitor × 0.95, floored at
 *   direct × 0.05. That made us vulnerable to a price-poisoning attack: a
 *   sybil attacker registers a tiny low-priced offer (single sVVV stake, ~$50)
 *   for a popular model, our pricer follows them down to ~5% of direct, and
 *   the attacker (or anyone) buys from us at near-zero markup until our daily
 *   DIEM allowance is drained. At v0 the bounded loss was ~$0.50/day. At
 *   scale it'd be material.
 *
 *   The fix: take the P_n of the healthy market as the reference price. With
 *   P25 (default), an attacker needs to control ≥25% of the healthy supply
 *   to drag our floor down — orders of magnitude more expensive than a single
 *   stake. The reference is computed independently for input and output legs.
 *
 * Division of authority:
 *   - register-seller / register-antseed / register-carpe-diem owns existence + caps +
 *     payout_address + active.
 *   - This script owns price. It writes absolute prices and never touches cost_multiplier.
 *
 * Safety rails:
 *   - Skip models where there's no healthy competitor besides us.
 *   - Hard floor at PRICER_MIN_MULTIPLIER_FRAC × direct (default 0.25). Defense-in-depth.
 *   - Churn band: skip PATCH if the change is < PRICER_CHURN_FRAC.
 *   - Rate limit ~28 PATCH/min via 2.1s sleeps.
 *
 * Channel selection:
 *   - Surplus channel: always runs (SURPLUS_BASE_URL required).
 *   - AntSeed channel: runs only if ANTSEED_BASE_URL is set. Sells Venice inference
 *     through the antseed.com marketplace; settles USDC on Base (→ harvest swap).
 *   - carpe-diem channel: DEPRECATED / SHELVED (2026-06-06 Angus reframe — carpe-diem
 *     is a managed-capacity vault, not a sell-through marketplace; STRATEGY §11). Off by
 *     default; runs only if CARPE_DIEM_BASE_URL is explicitly set. Retained for
 *     reconsideration if it ever becomes truly seller-managed. See backlog CD-SHELVED.
 *
 * Allocation logging: each tick emits a per-channel summary so routing decisions
 * are auditable. Each run also records its repricing decisions and a
 * current-offers snapshot to `.stats/` (lib/stats-store.ts) for the dashboard's
 * off-chain feed — OBSERVE-ONLY: a stats write failure warns and never affects
 * pricing, and nothing in `.stats/` feeds back into price computation.
 *
 * Run:  npm run pricer
 */
import {env, VENICE_BASE_URL} from "./lib/env.js";
import {authenticate, listOffers, patchOffer, type Offer} from "./lib/surplus.js";
import {
    listOffers as asListOffers,
    patchOffer as asPatchOffer,
    getMarket as asGetMarket,
    antseedConfigured,
    type AntseedOffer,
} from "./lib/antseed.js";
import {
    authenticate as cdAuthenticate,
    listOffers as cdListOffers,
    patchOffer as cdPatchOffer,
    getMarket as cdGetMarket,
    carpeDiemConfigured,
    type CdOffer,
} from "./lib/carpe-diem.js";
import {
    appendDecisions,
    buildOfferRow,
    signedChangeFrac,
    writeOffersSnapshot,
    type ActiveOfferRow,
    type PricerDecisionRow,
} from "./lib/stats-store.js";

/** One row of an offer book from `/api/inference/markets/{model}`. */
type OfferBookOffer = {
    offer_id: string;
    rank?: number;
    effective_input_per_1m?: number | null;
    effective_output_per_1m?: number | null;
    available?: boolean | null;
    healthy?: boolean | null;
    volume_24h_usd?: number | null;
    trades_24h?: number | null;
};

type OfferBook = {
    model: string;
    offers: OfferBookOffer[];
    direct_price?: {
        input_per_1m?: number | null;
        output_per_1m?: number | null;
    };
    volume_24h?: number | null;
};

async function fetchOfferBook(modelId: string): Promise<OfferBook | null> {
    const url = `${env.surplusBaseUrl}/api/inference/markets/${encodeURIComponent(modelId)}`;
    const res = await fetch(url);
    if (res.status === 404) {
        // Model isn't in Surplus's marketplace catalog (e.g. niche Venice-only model). Skip.
        return null;
    }
    if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`GET ${url} -> ${res.status}: ${body.slice(0, 200)}`);
    }
    const json = (await res.json()) as OfferBook;
    if (!Array.isArray(json.offers)) {
        throw new Error(`GET ${url}: missing offers array`);
    }
    return json;
}

function normalizeUrl(u: string): string {
    return u.toLowerCase().replace(/\/+$/, "");
}

function isVenice(o: Offer): boolean {
    return normalizeUrl(o.seller_base_url) === normalizeUrl(VENICE_BASE_URL);
}

/** Round to 6 significant digits — Surplus stores prices as floats; this avoids gratuitous
 *  precision noise (e.g. 2.34 * 0.95 = 2.2229999999999997). */
function round(n: number): number {
    if (!isFinite(n) || n <= 0) return n;
    const digits = 6;
    const mag = Math.pow(10, digits - Math.ceil(Math.log10(n)));
    return Math.round(n * mag) / mag;
}

function pctChange(from: number | undefined | null, to: number): number {
    if (from === undefined || from === null || from <= 0) return Infinity;
    return Math.abs(to - from) / from;
}

/**
 * Reference price for a model = P_n of healthy+available competitors (excluding ourselves).
 *
 * Concrete behaviour: filter to the set of offers Surplus actually routes to, sort by price,
 * pick the offer at the configured percentile (0.25 by default = 25th percentile by count).
 * For small competitor sets P25 just means "the 2nd cheapest" (still better than chasing the
 * single absolute cheapest). For large sets it's a genuinely robust signal — an attacker
 * would need ≥25% of the healthy supply to manipulate it.
 *
 * Returns null when there's no healthy competitor to reference against.
 */
function computeReference(
    book: OfferBook,
    ourOfferId: string,
    percentile: number,
): {inRef: number; outRef: number; healthyCount: number; cheapestIn: number; cheapestOut: number} | null {
    const candidates = book.offers.filter((o) =>
        o.offer_id !== ourOfferId
        && o.healthy === true
        && o.available === true
        && o.effective_input_per_1m !== null
        && o.effective_input_per_1m !== undefined
        && o.effective_input_per_1m > 0
        && o.effective_output_per_1m !== null
        && o.effective_output_per_1m !== undefined
        && o.effective_output_per_1m > 0,
    );

    if (candidates.length === 0) return null;

    const inSorted = [...candidates].sort(
        (a, b) => (a.effective_input_per_1m ?? 0) - (b.effective_input_per_1m ?? 0),
    );
    const outSorted = [...candidates].sort(
        (a, b) => (a.effective_output_per_1m ?? 0) - (b.effective_output_per_1m ?? 0),
    );

    // Pick the offer at the percentile. Math.max(0, …) guards against fractions that round to -1.
    // ceil(N×p) - 1 gives us the natural "Nth-from-bottom" index — for N=20, p=0.25 → index 4
    // (i.e. the 5th-cheapest, leaving 4 below). For N=2, p=0.25 → index 0 (the cheapest, since
    // we'd otherwise pick "fractionally below the 1st"). For N=1, also 0.
    const idx = Math.max(0, Math.ceil(candidates.length * percentile) - 1);

    return {
        inRef: inSorted[idx].effective_input_per_1m as number,
        outRef: outSorted[idx].effective_output_per_1m as number,
        healthyCount: candidates.length,
        cheapestIn: inSorted[0].effective_input_per_1m as number,
        cheapestOut: outSorted[0].effective_output_per_1m as number,
    };
}

type Plan =
    | {
        kind: "patch";
        targetIn: number;
        targetOut: number;
        fromIn?: number;
        fromOut?: number;
        refIn: number;
        refOut: number;
        cheapestIn: number;
        cheapestOut: number;
        healthyCount: number;
        floorWasHit: boolean;
    }
    | {kind: "skip"; reason: string};

function plan(offer: Offer, book: OfferBook): Plan {
    const ref = computeReference(book, offer.id, env.pricerReferencePercentile);
    if (ref === null) {
        // No healthy competitors (we may be the only available seller, or all others are at cap)
        return {kind: "skip", reason: "no healthy competitor"};
    }

    const directIn = book.direct_price?.input_per_1m;
    const directOut = book.direct_price?.output_per_1m;
    if (
        directIn === undefined || directIn === null || directIn <= 0
        || directOut === undefined || directOut === null || directOut <= 0
    ) {
        return {kind: "skip", reason: "missing direct price (can't compute floor)"};
    }

    const undercut = 1 - env.pricerUndercutFrac;
    const floorFrac = env.pricerMinMultiplierFrac;

    const candidateIn = ref.inRef * undercut;
    const candidateOut = ref.outRef * undercut;
    const floorIn = directIn * floorFrac;
    const floorOut = directOut * floorFrac;

    const targetIn = round(Math.max(candidateIn, floorIn));
    const targetOut = round(Math.max(candidateOut, floorOut));
    const floorWasHit = candidateIn < floorIn || candidateOut < floorOut;

    const changeIn = pctChange(offer.price_input_per_1m, targetIn);
    const changeOut = pctChange(offer.price_output_per_1m, targetOut);
    const maxChange = Math.max(changeIn, changeOut);

    if (maxChange < env.pricerChurnFrac) {
        return {kind: "skip", reason: "within churn band"};
    }

    return {
        kind: "patch",
        targetIn,
        targetOut,
        fromIn: offer.price_input_per_1m,
        fromOut: offer.price_output_per_1m,
        refIn: ref.inRef,
        refOut: ref.outRef,
        cheapestIn: ref.cheapestIn,
        cheapestOut: ref.cheapestOut,
        healthyCount: ref.healthyCount,
        floorWasHit,
    };
}

function fmt(n: number | undefined | null): string {
    if (n === undefined || n === null) return "—";
    return n.toFixed(n < 1 ? 4 : 2);
}

// ─── Stats feed plumbing (observe-only) ───────────────────────────────────────

/** Per-channel run result. `decisions`/`feedOffers` are a side product for the
 *  dashboard stats feed — collected here, persisted by main(); they never feed
 *  back into pricing. */
type ChannelResult = {
    patched: number;
    skipped: number;
    failed: number;
    decisions: PricerDecisionRow[];
    feedOffers: ActiveOfferRow[];
};

/** Record one applied repricing (rows are only recorded for successful PATCHes,
 *  so the feed reflects prices that actually changed). */
function decisionRow(model: string, channel: string, p: Extract<Plan, {kind: "patch"}>): PricerDecisionRow {
    return {
        timestamp: Math.floor(Date.now() / 1000),
        model,
        channel,
        targetInput: p.targetIn,
        referenceP25: p.refIn,
        p25Count: p.healthyCount,
        floorHit: p.floorWasHit,
        changeFrac: signedChangeFrac(p.fromIn, p.targetIn),
    };
}

// ─── carpe-diem channel helpers ──────────────────────────────────────────────

/** Map a carpe-diem market's offer entries to the internal OfferBookOffer shape. */
function mapCdOffer(entry: import("./lib/carpe-diem.js").CdOfferBookEntry): OfferBookOffer {
    return {
        offer_id: entry.offer_id,
        effective_input_per_1m: entry.price_input_per_1m ?? null,
        effective_output_per_1m: entry.price_output_per_1m ?? null,
        available: entry.available ?? null,
        healthy: entry.healthy ?? null,
        volume_24h_usd: entry.volume_24h_usd ?? null,
    };
}

/** Map a carpe-diem market to the internal OfferBook shape so plan() can reuse it. */
function cdMarketToBook(market: import("./lib/carpe-diem.js").CdMarket): OfferBook {
    return {
        model: market.model,
        offers: market.offers.map(mapCdOffer),
        direct_price: market.direct_price
            ? {
                input_per_1m: market.direct_price.input_per_1m ?? null,
                output_per_1m: market.direct_price.output_per_1m ?? null,
            }
            : undefined,
        volume_24h: market.volume_24h_usd ?? null,
    };
}

/** Construct a minimal Offer-shaped object from a CdOffer for use in plan(). */
function cdOfferToSurplusShape(o: CdOffer): Offer {
    return {
        id: o.id,
        model: o.model,
        seller_base_url: VENICE_BASE_URL,
        price_input_per_1m: o.price_input_per_1m,
        price_output_per_1m: o.price_output_per_1m,
        active: o.active,
    };
}

// ─── AntSeed channel helpers ──────────────────────────────────────────────────

/** Map an AntSeed market's offer entries to the internal OfferBookOffer shape. */
function mapAntseedOffer(entry: import("./lib/antseed.js").AntseedMarketOffer): OfferBookOffer {
    return {
        offer_id: entry.offer_id,
        effective_input_per_1m: entry.price_input_per_1m ?? null,
        effective_output_per_1m: entry.price_output_per_1m ?? null,
        available: entry.available ?? null,
        healthy: entry.healthy ?? null,
        volume_24h_usd: entry.volume_24h_usd ?? null,
    };
}

/** Map an AntSeed market to the internal OfferBook shape so plan() can reuse it. */
function antseedMarketToBook(market: import("./lib/antseed.js").AntseedMarket): OfferBook {
    return {
        model: market.model,
        offers: market.offers.map(mapAntseedOffer),
        direct_price: market.direct_price
            ? {
                input_per_1m: market.direct_price.input_per_1m ?? null,
                output_per_1m: market.direct_price.output_per_1m ?? null,
            }
            : undefined,
        volume_24h: market.volume_24h_usd ?? null,
    };
}

/** Construct a minimal Offer-shaped object from an AntseedOffer for use in plan(). */
function antseedOfferToSurplusShape(o: AntseedOffer): Offer {
    return {
        id: o.id,
        model: o.model,
        seller_base_url: VENICE_BASE_URL,
        price_input_per_1m: o.price_input_per_1m,
        price_output_per_1m: o.price_output_per_1m,
        active: o.active,
    };
}

// ─── Channel runners ──────────────────────────────────────────────────────────

async function runSurplusChannel(sellerKey: string): Promise<ChannelResult> {
    console.log("\n── Surplus channel ──────────────────────────────────────────");

    const all = await listOffers(sellerKey);
    const ours = all.filter((o) => isVenice(o) && o.active);
    console.log(`  ${ours.length} active Venice offers`);

    const books = new Map<string, OfferBook | null>();
    await Promise.all(
        ours.map(async (o) => {
            try {
                const book = await fetchOfferBook(o.model);
                books.set(o.model, book);
            } catch (e) {
                console.error(`  ✗ ${o.model}: ${(e as Error).message}`);
                books.set(o.model, null);
            }
        }),
    );
    const hit = Array.from(books.values()).filter((b) => b !== null).length;
    console.log(`  ${hit}/${ours.length} offer books fetched`);

    let patched = 0;
    let skipped = 0;
    let failed = 0;
    const decisions: PricerDecisionRow[] = [];
    const feedOffers: ActiveOfferRow[] = [];

    for (const offer of ours) {
        const book = books.get(offer.model) ?? null;

        // Observe-only feed snapshot — competitor fields degrade to null when
        // the book is missing. Mutated to the fresh target if a PATCH lands.
        const snap = buildOfferRow({
            model: offer.model,
            channel: "surplus",
            ourOfferId: offer.id,
            ourPrice: offer.price_input_per_1m,
            book,
        });
        if (snap) feedOffers.push(snap);

        if (!book) {
            console.log(`  ? ${offer.model}  no offer book — skipping`);
            skipped++;
            continue;
        }

        const p = plan(offer, book);

        if (p.kind === "skip") {
            console.log(`  ⏭ ${offer.model}  skip — ${p.reason}`);
            skipped++;
            continue;
        }

        try {
            await patchOffer(sellerKey, offer.id, {
                price_input_per_1m: p.targetIn,
                price_output_per_1m: p.targetOut,
            });
            const floorNote = p.floorWasHit ? " [floor hit]" : "";
            console.log(
                `  ✓ ${offer.model}  ${fmt(p.fromIn)}→${fmt(p.targetIn)} in / ${fmt(p.fromOut)}→${fmt(p.targetOut)} out  `
                    + `(ref ${fmt(p.refIn)}/${fmt(p.refOut)} P25 of ${p.healthyCount}h; cheapest ${fmt(p.cheapestIn)}/${fmt(p.cheapestOut)})${floorNote}`,
            );
            patched++;
            decisions.push(decisionRow(offer.model, "surplus", p));
            if (snap) snap.ourPrice = p.targetIn;
        } catch (e) {
            console.error(`  ✗ ${offer.model}  PATCH failed: ${(e as Error).message}`);
            failed++;
        }
        await new Promise((r) => setTimeout(r, 2100));
    }

    console.log(`  channel done: patched=${patched} skipped=${skipped} failed=${failed}`);
    return {patched, skipped, failed, decisions, feedOffers};
}

async function runCarpeDiemChannel(): Promise<ChannelResult> {
    console.log("\n── carpe-diem channel ───────────────────────────────────────");

    const token = await cdAuthenticate();
    console.log("  ✓ authenticated");

    const allOffers = await cdListOffers(token);
    const ours = allOffers.filter((o) => o.active);
    console.log(`  ${ours.length} active offers`);

    let patched = 0;
    let skipped = 0;
    let failed = 0;
    const decisions: PricerDecisionRow[] = [];
    const feedOffers: ActiveOfferRow[] = [];

    for (const offer of ours) {
        let market: import("./lib/carpe-diem.js").CdMarket | null = null;
        let marketError: Error | null = null;
        try {
            market = await cdGetMarket(offer.model);
        } catch (e) {
            marketError = e as Error;
        }

        const book = market ? cdMarketToBook(market) : null;

        // Observe-only feed snapshot (see runSurplusChannel).
        const snap = buildOfferRow({
            model: offer.model,
            channel: "carpe-diem",
            ourOfferId: offer.id,
            ourPrice: offer.price_input_per_1m,
            book,
        });
        if (snap) feedOffers.push(snap);

        if (marketError) {
            console.error(`  ✗ ${offer.model}: ${marketError.message}`);
            failed++;
            continue;
        }

        if (!market || !book) {
            console.log(`  ? ${offer.model}  model not in carpe-diem catalog — skipping`);
            skipped++;
            continue;
        }

        const surplusShapedOffer = cdOfferToSurplusShape(offer);
        const p = plan(surplusShapedOffer, book);

        if (p.kind === "skip") {
            console.log(`  ⏭ ${offer.model}  skip — ${p.reason}`);
            skipped++;
            continue;
        }

        try {
            await cdPatchOffer(token, offer.id, {
                price_input_per_1m: p.targetIn,
                price_output_per_1m: p.targetOut,
            });
            const floorNote = p.floorWasHit ? " [floor hit]" : "";
            console.log(
                `  ✓ ${offer.model}  ${fmt(p.fromIn)}→${fmt(p.targetIn)} in / ${fmt(p.fromOut)}→${fmt(p.targetOut)} out${floorNote}`,
            );
            patched++;
            decisions.push(decisionRow(offer.model, "carpe-diem", p));
            if (snap) snap.ourPrice = p.targetIn;
        } catch (e) {
            console.error(`  ✗ ${offer.model}  PATCH failed: ${(e as Error).message}`);
            failed++;
        }
        await new Promise((r) => setTimeout(r, 2100));
    }

    console.log(`  channel done: patched=${patched} skipped=${skipped} failed=${failed}`);
    return {patched, skipped, failed, decisions, feedOffers};
}

async function runAntseedChannel(): Promise<ChannelResult> {
    console.log("\n── AntSeed channel ──────────────────────────────────────────");

    const allOffers = await asListOffers();
    const ours = allOffers.filter((o) => o.active);
    console.log(`  ${ours.length} active offers`);

    let patched = 0;
    let skipped = 0;
    let failed = 0;
    const decisions: PricerDecisionRow[] = [];
    const feedOffers: ActiveOfferRow[] = [];

    for (const offer of ours) {
        let market: import("./lib/antseed.js").AntseedMarket | null = null;
        let marketError: Error | null = null;
        try {
            market = await asGetMarket(offer.model);
        } catch (e) {
            marketError = e as Error;
        }

        const book = market ? antseedMarketToBook(market) : null;

        // Observe-only feed snapshot (see runSurplusChannel).
        const snap = buildOfferRow({
            model: offer.model,
            channel: "antseed",
            ourOfferId: offer.id,
            ourPrice: offer.price_input_per_1m,
            book,
        });
        if (snap) feedOffers.push(snap);

        if (marketError) {
            console.error(`  ✗ ${offer.model}: ${marketError.message}`);
            failed++;
            continue;
        }

        if (!market || !book) {
            console.log(`  ? ${offer.model}  model not in AntSeed market view — skipping`);
            skipped++;
            continue;
        }

        const surplusShapedOffer = antseedOfferToSurplusShape(offer);
        const p = plan(surplusShapedOffer, book);

        if (p.kind === "skip") {
            console.log(`  ⏭ ${offer.model}  skip — ${p.reason}`);
            skipped++;
            continue;
        }

        try {
            await asPatchOffer(offer.id, {
                price_input_per_1m: p.targetIn,
                price_output_per_1m: p.targetOut,
            });
            const floorNote = p.floorWasHit ? " [floor hit]" : "";
            console.log(
                `  ✓ ${offer.model}  ${fmt(p.fromIn)}→${fmt(p.targetIn)} in / ${fmt(p.fromOut)}→${fmt(p.targetOut)} out${floorNote}`,
            );
            patched++;
            decisions.push(decisionRow(offer.model, "antseed", p));
            if (snap) snap.ourPrice = p.targetIn;
        } catch (e) {
            console.error(`  ✗ ${offer.model}  PATCH failed: ${(e as Error).message}`);
            failed++;
        }
        await new Promise((r) => setTimeout(r, 2100));
    }

    console.log(`  channel done: patched=${patched} skipped=${skipped} failed=${failed}`);
    return {patched, skipped, failed, decisions, feedOffers};
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
    console.log(`Pricer run @ ${new Date().toISOString()}`);
    console.log(
        `  reference percentile = P${Math.round(env.pricerReferencePercentile * 100)} of healthy+available competitors`,
    );
    console.log(`  undercut             = ${(env.pricerUndercutFrac * 100).toFixed(1)}% below reference`);
    console.log(`  floor                = direct × ${env.pricerMinMultiplierFrac} (defense-in-depth)`);

    const channels = ["surplus"];
    if (antseedConfigured()) channels.push("antseed");
    if (carpeDiemConfigured()) channels.push("carpe-diem (deprecated/shelved)");
    console.log(`  channels             = ${channels.join(", ")}`);

    console.log(`\nAuthenticating with Surplus...`);
    const sellerKey = await authenticate();
    console.log(`  ✓ got seller key`);

    // Stats feed accumulators (observe-only). Persisted after EACH channel so a
    // later channel throwing doesn't lose an earlier channel's rows: decisions
    // are an append-log (splice → only new rows each call), offers a full
    // snapshot (rewritten with everything collected so far).
    const allDecisions: PricerDecisionRow[] = [];
    const allFeedOffers: ActiveOfferRow[] = [];
    const persistFeed = () => {
        try {
            const fresh = allDecisions.splice(0);
            appendDecisions(fresh);
            writeOffersSnapshot(allFeedOffers);
            console.log(`  stats: +${fresh.length} decisions, ${allFeedOffers.length} offers in snapshot`);
        } catch (e) {
            console.warn(`  ⚠ stats feed write failed (non-fatal): ${(e as Error).message}`);
        }
    };

    const surplusResult = await runSurplusChannel(sellerKey);
    allDecisions.push(...surplusResult.decisions);
    allFeedOffers.push(...surplusResult.feedOffers);
    persistFeed();
    let anyFailed = surplusResult.failed > 0;

    if (antseedConfigured()) {
        const asResult = await runAntseedChannel();
        allDecisions.push(...asResult.decisions);
        allFeedOffers.push(...asResult.feedOffers);
        persistFeed();
        anyFailed = anyFailed || asResult.failed > 0;
    }

    if (carpeDiemConfigured()) {
        const cdResult = await runCarpeDiemChannel();
        allDecisions.push(...cdResult.decisions);
        allFeedOffers.push(...cdResult.feedOffers);
        persistFeed();
        anyFailed = anyFailed || cdResult.failed > 0;
    }

    console.log("\n── Summary ──────────────────────────────────────────────────");
    if (anyFailed) {
        console.error("One or more PATCH(es) failed. Exiting non-zero.");
        process.exit(1);
    }
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
