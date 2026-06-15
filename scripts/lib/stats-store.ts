/**
 * Stats feed store — file-backed persistence for the dashboard's off-chain feed.
 *
 * The dashboard's "Pricer decisions" and "Active offers" tables (web/lib/stats.ts)
 * read a `/stats.json` document. This module is the write side: the pricer records
 * each run's repricing decisions and a current-offers snapshot here, and the cron
 * service's stats server (lib/stats-server.ts) reads them back per request.
 *
 * Why files, not a DB: the cron service spawns pricer.ts as a CHILD process
 * (cron.ts → spawn), so the recorder and the server live in different processes.
 * A module-relative `.stats/` dir is the simplest durable bridge — both sides
 * resolve the same absolute path regardless of cwd. Writes are atomic
 * (tmp + rename) so the server never reads a half-written file.
 *
 * Layout:
 *   .stats/decisions.jsonl — one PricerDecisionRow per line, append-order
 *                            (oldest first), rotated to the last 500 rows.
 *   .stats/offers.json     — {generatedAt, offers}: full snapshot, overwritten
 *                            each pricer run.
 *
 * OBSERVE-ONLY: nothing here feeds back into pricing. All read functions are
 * non-throwing (missing/corrupt data degrades to empty), and the pricer wraps
 * its write calls so a stats failure can never break a repricing run.
 *
 * The row types mirror web/lib/stats.ts field-for-field — change them in
 * lockstep or the dashboard tables go blank.
 */
import {mkdirSync, readFileSync, renameSync, writeFileSync} from "fs";
import {dirname, join} from "path";
import {fileURLToPath} from "url";
import type {OfferBook} from "./pricer-core.js";

/** One pricer decision row — mirrors `PricerDecision` in web/lib/stats.ts. */
export type PricerDecisionRow = {
    /** Seconds since epoch when the decision was made. */
    timestamp: number;
    /** Model identifier (e.g. "llama-3.3-70b"). */
    model: string;
    /** Distribution channel ("surplus" | "antseed" | "carpe-diem"). */
    channel: string;
    /** Target price in USD per 1M input tokens. */
    targetInput: number;
    /** 25th-percentile reference price from the market snapshot (input leg). */
    referenceP25: number;
    /** Number of healthy offers that constituted the P25 sample. */
    p25Count: number;
    /** Whether the floor price constraint was binding. */
    floorHit: boolean;
    /** Signed fractional change from the previous price (e.g. -0.03 = −3%). */
    changeFrac: number;
};

/** One live offer row — mirrors `ActiveOffer` in web/lib/stats.ts. */
export type ActiveOfferRow = {
    model: string;
    channel: string;
    /** Our current listed price (USD per 1M input tokens). */
    ourPrice: number;
    /** Cheapest healthy competitor at snapshot time, or null if unavailable. */
    cheapestHealthy: number | null;
    /** Our rank among all offers for this model/channel, or null if unavailable. */
    ourRank: number | null;
    /** Estimated 24h traded volume for this model (USD), or null if unavailable. */
    volume24hUsd: number | null;
};

export type OffersSnapshot = {
    /** Seconds since epoch the snapshot was written. */
    generatedAt: number;
    offers: ActiveOfferRow[];
};

/** Keep roughly the last ~500 decisions (≈3 weeks at hourly ticks × a few models). */
export const MAX_DECISIONS = 500;

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Where the feed lives. STATS_DIR overrides (tests / unusual deploys); the
 * default is module-relative (`scripts/.stats`) so the pricer child process and
 * the cron parent agree on the path no matter what cwd they were spawned with.
 */
export function resolveStatsDir(): string {
    return process.env.STATS_DIR || join(__dirname, "..", ".stats");
}

function decisionsPath(dir: string): string {
    return join(dir, "decisions.jsonl");
}

function offersPath(dir: string): string {
    return join(dir, "offers.json");
}

/** Atomic write: tmp file + rename, so readers never see a torn file. */
function writeAtomic(path: string, content: string): void {
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, content);
    renameSync(tmp, path);
}

function readDecisionLines(dir: string): PricerDecisionRow[] {
    let raw: string;
    try {
        raw = readFileSync(decisionsPath(dir), "utf8");
    } catch {
        return []; // no file yet — feed is simply empty
    }
    const rows: PricerDecisionRow[] = [];
    for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        try {
            const row = JSON.parse(line) as PricerDecisionRow;
            // Light guard: a row the dashboard can't render is worse than no row.
            if (typeof row.timestamp === "number" && typeof row.model === "string") {
                rows.push(row);
            }
        } catch {
            // Corrupt line (e.g. truncated by a crash mid-append) — skip it.
        }
    }
    return rows;
}

/**
 * Append this run's decisions and rotate the file down to the newest
 * MAX_DECISIONS rows. Read-modify-write with an atomic rename — the file is
 * tiny (≤500 short lines) and writes happen once an hour, so rewriting beats
 * juggling append + separate rotation passes.
 */
export function appendDecisions(rows: PricerDecisionRow[], dir = resolveStatsDir()): void {
    if (rows.length === 0) return;
    mkdirSync(dir, {recursive: true});
    const all = [...readDecisionLines(dir), ...rows].slice(-MAX_DECISIONS);
    writeAtomic(decisionsPath(dir), all.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

/** Newest-first decisions, capped at `limit`. Non-throwing: [] on any failure. */
export function readDecisions(limit = 100, dir = resolveStatsDir()): PricerDecisionRow[] {
    try {
        return readDecisionLines(dir).reverse().slice(0, limit);
    } catch {
        return [];
    }
}

/** Overwrite the current-offers snapshot (full replacement each pricer run). */
export function writeOffersSnapshot(offers: ActiveOfferRow[], dir = resolveStatsDir()): void {
    mkdirSync(dir, {recursive: true});
    const snapshot: OffersSnapshot = {generatedAt: Math.floor(Date.now() / 1000), offers};
    writeAtomic(offersPath(dir), JSON.stringify(snapshot, null, 2) + "\n");
}

/** Latest offers snapshot, or null if none published yet. Non-throwing. */
export function readOffersSnapshot(dir = resolveStatsDir()): OffersSnapshot | null {
    try {
        const parsed = JSON.parse(readFileSync(offersPath(dir), "utf8")) as OffersSnapshot;
        if (!Array.isArray(parsed.offers)) return null;
        return parsed;
    } catch {
        return null;
    }
}

// ─── Row-construction helpers (pure; used by pricer.ts, tested in stats.test.ts) ──

/**
 * Signed fractional price change for the feed (pricer-core's pctChange is
 * absolute + Infinity-on-missing, which suits churn checks but not display).
 * No previous price → 0 (a fresh listing isn't a "change").
 */
export function signedChangeFrac(from: number | undefined | null, to: number): number {
    if (from === undefined || from === null || from <= 0) return 0;
    return (to - from) / from;
}

/** Cheapest healthy+available competitor's input price in a book, or null. */
export function cheapestHealthyInput(book: OfferBook, ourOfferId: string): number | null {
    let cheapest: number | null = null;
    for (const o of book.offers) {
        if (o.offer_id === ourOfferId) continue;
        if (o.healthy !== true || o.available !== true) continue;
        const p = o.effective_input_per_1m;
        if (p === null || p === undefined || p <= 0) continue;
        if (cheapest === null || p < cheapest) cheapest = p;
    }
    return cheapest;
}

/**
 * Build one ActiveOfferRow from data the pricer already fetched. `book` is the
 * per-model market view (null when the fetch failed / model not in catalog —
 * competitor fields degrade to null and the dashboard renders "—").
 * Returns null when we don't even know our own price (nothing to render).
 *
 * volume24hUsd uses the book-level `volume_24h` (Surplus's per-model 24h
 * volume; assumed USD-denominated — the per-offer field is explicitly
 * `volume_24h_usd` and the book field is its model-level aggregate).
 */
export function buildOfferRow(args: {
    model: string;
    channel: string;
    ourOfferId: string;
    ourPrice: number | undefined;
    book: OfferBook | null;
}): ActiveOfferRow | null {
    if (args.ourPrice === undefined || args.ourPrice === null) return null;
    const ourEntry = args.book?.offers.find((o) => o.offer_id === args.ourOfferId);
    return {
        model: args.model,
        channel: args.channel,
        ourPrice: args.ourPrice,
        cheapestHealthy: args.book ? cheapestHealthyInput(args.book, args.ourOfferId) : null,
        ourRank: typeof ourEntry?.rank === "number" ? ourEntry.rank : null,
        volume24hUsd: args.book?.volume_24h ?? null,
    };
}
