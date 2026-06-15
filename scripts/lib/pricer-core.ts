/**
 * Pure core of the multi-channel pricer — extracted for testability.
 *
 * computeReference() and plan() contain no I/O; they operate on plain data.
 * pricer.ts imports and calls these; pricer.test.ts tests them in isolation.
 */

export type OfferBookOffer = {
    offer_id: string;
    rank?: number;
    effective_input_per_1m?: number | null;
    effective_output_per_1m?: number | null;
    available?: boolean | null;
    healthy?: boolean | null;
    volume_24h_usd?: number | null;
    trades_24h?: number | null;
};

export type OfferBook = {
    model: string;
    offers: OfferBookOffer[];
    direct_price?: {
        input_per_1m?: number | null;
        output_per_1m?: number | null;
    };
    volume_24h?: number | null;
};

export type OurOffer = {
    id: string;
    model: string;
    price_input_per_1m?: number;
    price_output_per_1m?: number;
};

export type Plan =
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

export type PricerConfig = {
    referencePercentile: number; // e.g. 0.25 = P25
    undercutFrac: number;        // e.g. 0.05 = undercut 5% below reference
    minMultiplierFrac: number;   // e.g. 0.25 = floor at 25% of direct price
    churnFrac: number;           // e.g. 0.02 = skip patch if change < 2%
};

/** Round to 6 significant digits — avoids float noise in price patches. */
export function round(n: number): number {
    if (!isFinite(n) || n <= 0) return n;
    const digits = 6;
    const mag = Math.pow(10, digits - Math.ceil(Math.log10(n)));
    return Math.round(n * mag) / mag;
}

export function pctChange(from: number | undefined | null, to: number): number {
    if (from === undefined || from === null || from <= 0) return Infinity;
    return Math.abs(to - from) / from;
}

/**
 * Reference price = P_n of healthy+available competitors (excluding our own offer).
 * Returns null when no eligible competitors exist.
 */
export function computeReference(
    book: OfferBook,
    ourOfferId: string,
    percentile: number,
): {inRef: number; outRef: number; healthyCount: number; cheapestIn: number; cheapestOut: number} | null {
    const candidates = book.offers.filter(
        (o) =>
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

    const idx = Math.max(0, Math.ceil(candidates.length * percentile) - 1);

    return {
        inRef: inSorted[idx].effective_input_per_1m as number,
        outRef: outSorted[idx].effective_output_per_1m as number,
        healthyCount: candidates.length,
        cheapestIn: inSorted[0].effective_input_per_1m as number,
        cheapestOut: outSorted[0].effective_output_per_1m as number,
    };
}

/** Compute a pricing plan for one offer given its offer book and config. */
export function plan(offer: OurOffer, book: OfferBook, config: PricerConfig): Plan {
    const ref = computeReference(book, offer.id, config.referencePercentile);
    if (ref === null) {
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

    const undercut = 1 - config.undercutFrac;
    const floorFrac = config.minMultiplierFrac;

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

    if (maxChange < config.churnFrac) {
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
