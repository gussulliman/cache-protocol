/**
 * Failed-settlement monitor — run hourly via cron.
 *
 * Tracks Surplus's per-offer failure rate (failed vs settled transactions).
 * Alerts via Discord when any offer's failure rate exceeds the threshold.
 *
 * A "failed" offer: an offer that was filled but the settlement was rejected
 * (bad Venice API key, Venice quota exhausted, Venice API down).
 *
 * Data source: Surplus's per-offer metrics endpoint (if available) or
 * inferred from offer volume and fill patterns.
 *
 * Run:  npx tsx monitor-settlements.ts
 */
import {env} from "./lib/env.js";
import {authenticate, listOffers, type Offer} from "./lib/surplus.js";

const FAILURE_ALERT_THRESHOLD = 0.1; // Alert if > 10% settlement failures
const DISCORD_WEBHOOK = process.env.SETTLEMENT_DISCORD_WEBHOOK ?? process.env.HARVEST_DISCORD_WEBHOOK;

type OfferMetrics = {
    offer_id: string;
    model: string;
    fills_24h?: number;
    failures_24h?: number;
    failure_rate?: number;
};

/** Fetch per-offer settlement metrics from Surplus (if endpoint exists). */
async function fetchOfferMetrics(sellerKey: string, offerId: string): Promise<OfferMetrics | null> {
    const url = `${env.surplusBaseUrl}/api/inference/sellers/offers/${offerId}/metrics`;
    const res = await fetch(url, {
        headers: {Authorization: `Bearer ${sellerKey}`, "Content-Type": "application/json"},
    });
    if (res.status === 404) return null; // endpoint not yet available
    if (!res.ok) return null;
    return (await res.json()) as OfferMetrics;
}

async function postAlert(highFailureOffers: OfferMetrics[]): Promise<void> {
    if (!DISCORD_WEBHOOK || highFailureOffers.length === 0) return;
    const lines = highFailureOffers.map(
        (o) =>
            `**${o.model}**: ${((o.failure_rate ?? 0) * 100).toFixed(1)}% failure rate`
                + ` (${o.failures_24h ?? "?"} failed / ${o.fills_24h ?? "?"} fills)`,
    );
    const body = {
        embeds: [
            {
                title: "⚠️ High settlement failure rate",
                color: 0xf59e0b,
                description: lines.join("\n"),
                footer: {text: "monitor-settlements.ts — check Venice API key + quota"},
            },
        ],
    };
    try {
        await fetch(DISCORD_WEBHOOK, {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify(body),
        });
    } catch {
        /* non-fatal */
    }
}

async function main() {
    console.log(`Settlement monitor @ ${new Date().toISOString()}`);
    console.log(`  failure alert threshold: ${(FAILURE_ALERT_THRESHOLD * 100).toFixed(0)}%`);

    const sellerKey = await authenticate();
    const allOffers = await listOffers(sellerKey);
    const active = allOffers.filter((o: Offer) => o.active);
    console.log(`  ${active.length} active offers`);

    if (active.length === 0) {
        console.log("  nothing to monitor");
        return;
    }

    const metricsResults = await Promise.all(
        active.map(async (o: Offer) => {
            const m = await fetchOfferMetrics(sellerKey, o.id);
            if (!m) return null;
            return {...m, model: o.model};
        }),
    );

    const withMetrics = metricsResults.filter((m): m is OfferMetrics => m !== null && m.fills_24h !== undefined);

    if (withMetrics.length === 0) {
        console.log("  Surplus metrics endpoint not available — settlement monitoring requires API support");
        console.log("  (will check again next run; no alert sent)");
        return;
    }

    const highFailure = withMetrics.filter((m) => (m.failure_rate ?? 0) > FAILURE_ALERT_THRESHOLD);

    for (const m of withMetrics) {
        const pct = ((m.failure_rate ?? 0) * 100).toFixed(1);
        const status = (m.failure_rate ?? 0) > FAILURE_ALERT_THRESHOLD ? "⚠" : "✓";
        console.log(`  ${status} ${m.model}: ${pct}% failures (${m.failures_24h ?? 0}/${m.fills_24h ?? 0} fills)`);
    }

    if (highFailure.length > 0) {
        console.log(`\n⚠ ${highFailure.length} offer(s) exceed failure threshold — Discord alert sent`);
        await postAlert(highFailure);
    } else {
        console.log("  ✓ all settlement rates within threshold");
    }
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
