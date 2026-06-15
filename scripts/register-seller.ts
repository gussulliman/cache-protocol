/**
 * One-shot reconciler: register the operator wallet as a seller on Surplus and ensure each Venice
 * model has an offer that matches the intended config (caps, payout_address, active).
 *
 * Division of authority between this script and pricer.ts:
 *   - register-seller (this) is the authority on offer EXISTENCE + payout_address + caps + active.
 *   - pricer.ts is the SOLE authority on ongoing pricing. It writes absolute
 *     price_input_per_1m / price_output_per_1m on Venice offers every hour, undercutting the
 *     cheapest competitor. We therefore deliberately DO NOT reconcile cost_multiplier or absolute
 *     prices here — otherwise the two scripts would fight, with each tick reverting the other.
 *   - env.costMultiplier is still used at offer CREATION (createOffer below) as a sensible starting
 *     price the pricer will then refine on its next tick.
 *
 * - Missing offers are created.
 * - Existing offers with drift (caps / payout / active) are PATCHed back into spec.
 * - Existing offers that match exactly are left alone.
 * - Duplicate active offers for the same model are ALL patched (Surplus permits multiples; we
 *   reconcile every one rather than leaving stale duplicates routable).
 * - Inactive Venice offers (active=false) for known models are flagged but NOT auto-reactivated —
 *   intentional, in case they were disabled manually.
 * - Cap-clearing (number → empty) is sent as explicit null. Each PATCH is self-verified by
 *   recomputing drift against the returned offer; if drift persists, the offer is marked failed.
 * - Active Venice offers for models no longer in Venice's discovery catalog are warned on (but
 *   not auto-deactivated — operator decides whether they're intentionally grandfathered).
 *
 * Exits non-zero if any reconciliation failed.
 *
 * Run:  npm run register-seller
 */
import {env, VENICE_BASE_URL} from "./lib/env.js";
import {
    authenticate,
    createOffer,
    discoverModels,
    listOffers,
    patchOffer,
    type Offer,
    type UpdateOfferInput,
} from "./lib/surplus.js";

type IntendedConfig = {
    cost_multiplier: number;
    cap_daily_usd?: number;
    cap_weekly_usd?: number;
    cap_monthly_usd?: number;
    payout_address: string;
};

function intended(): IntendedConfig {
    return {
        cost_multiplier: env.costMultiplier,
        cap_daily_usd: env.capDailyUsd,
        cap_weekly_usd: env.capWeeklyUsd,
        cap_monthly_usd: env.capMonthlyUsd,
        payout_address: env.vaultAddress,
    };
}

function normalizeUrl(u: string): string {
    return u.toLowerCase().replace(/\/+$/, "");
}

function isVenice(o: Offer): boolean {
    return normalizeUrl(o.seller_base_url) === normalizeUrl(VENICE_BASE_URL);
}

type DriftResult = {
    patch: UpdateOfferInput;
    drift: string[];
    /** True if the patch clears any cap (number -> null). */
    clearsCap: boolean;
};

function computeDrift(offer: Offer, want: IntendedConfig): DriftResult {
    const patch: UpdateOfferInput = {};
    const drift: string[] = [];
    let clearsCap = false;

    // NOTE: cost_multiplier and absolute price fields (price_input_per_1m / price_output_per_1m)
    // are intentionally OMITTED from the drift check. pricer.ts owns ongoing pricing — see file
    // header for the full division of authority.

    const capFields: Array<keyof Pick<Offer, "cap_daily_usd" | "cap_weekly_usd" | "cap_monthly_usd">> = [
        "cap_daily_usd",
        "cap_weekly_usd",
        "cap_monthly_usd",
    ];
    for (const field of capFields) {
        const offerVal = offer[field] ?? null;
        const wantVal = want[field] ?? null;
        if (offerVal !== wantVal) {
            patch[field] = wantVal;
            drift.push(`${field} ${offerVal ?? "—"} -> ${wantVal ?? "—"}`);
            if (offerVal !== null && wantVal === null) clearsCap = true;
        }
    }

    const wantPayout = want.payout_address.toLowerCase();
    if ((offer.payout_address ?? "").toLowerCase() !== wantPayout) {
        patch.payout_address = want.payout_address;
        drift.push(`payout_address ${offer.payout_address ?? "—"} -> ${want.payout_address}`);
    }
    return {patch, drift, clearsCap};
}

/// Surplus validation-probes every offer CREATION with a real Venice call,
/// spending our daily allowance (one-time per model — existing offers are
/// never re-probed, and price PATCHes are free). Cap creates per run so the
/// backlog of unlisted models drains a few per day for pennies instead of
/// torching the whole morning allowance that buyers should get. Observed
/// live 2026-06-11: an uncapped run of ~140 creates burned the full $0.50
/// epoch budget mid-run and 402'd everything after.
const MAX_CREATES_PER_RUN = Number(process.env.RECONCILE_MAX_CREATES ?? "5");

/// Model classes that can NEVER list, observed live 2026-06-11 — skip before
/// spending a create attempt on them:
///  - *-to-video: Surplus's validation probe hardcodes duration "4s", which
///    every Venice video model rejects (their probe bug, not ours).
///  - whisper/stt/tts: Surplus requires per-minute / per-1K-char pricing
///    fields (price_image_per_1m) our createOffer doesn't send yet.
const STRUCTURALLY_BROKEN = /-to-video$|whisper|(^|-)stt(-|$)|(^|-)tts(-|$)/i;

type MarketVolume = {v24: number; vTotal: number};

/// Public, unauthenticated market list — per-model 24h + all-time USD volume.
/// Used to order CREATE candidates so the per-run budget goes to the models
/// buyers actually trade (claude-opus alone clears $100s/day on Surplus)
/// instead of whatever discover returns first. Resilient: on failure the run
/// proceeds unranked rather than failing.
async function fetchMarketVolumes(): Promise<Map<string, MarketVolume>> {
    const out = new Map<string, MarketVolume>();
    try {
        const res = await fetch(`${env.surplusBaseUrl}/api/inference/markets`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const rows = (await res.json()) as Array<{
            model?: string;
            volume_24h_usd?: number | null;
            volume_total_usd?: number | null;
        }>;
        for (const r of rows) {
            if (r.model) out.set(r.model, {v24: r.volume_24h_usd ?? 0, vTotal: r.volume_total_usd ?? 0});
        }
    } catch (e) {
        console.warn(`  ⚠ markets fetch failed (${(e as Error).message}) — creates will be unranked`);
    }
    return out;
}

async function main() {
    console.log(`Operator wallet authenticating...`);
    const sellerKey = await authenticate();
    console.log(`  ✓ got seller key (prefix ${sellerKey.slice(0, 16)}…)`);

    console.log(`\nFetching existing offers...`);
    const existing = await listOffers(sellerKey);
    const veniceOffers = existing.filter(isVenice);
    console.log(`  ✓ ${existing.length} total, ${veniceOffers.length} Venice-backed`);

    console.log(`\nDiscovering Venice models...`);
    const {models} = await discoverModels(sellerKey, env.veniceApiKey, VENICE_BASE_URL);
    console.log(`  ✓ Venice exposes ${models.length} models`);

    // Highest-volume markets first, so the per-run create budget lists the
    // models most likely to actually sell. Existing offers are order-blind
    // (no budget applies to reconciling them), so one global sort is enough.
    const volumes = await fetchMarketVolumes();
    models.sort((a, b) => {
        const va = volumes.get(a.marketplaceName ?? "") ?? {v24: 0, vTotal: 0};
        const vb = volumes.get(b.marketplaceName ?? "") ?? {v24: 0, vTotal: 0};
        return vb.v24 - va.v24 || vb.vTotal - va.vTotal;
    });

    const want = intended();

    // Group ALL Venice offers by model so duplicates aren't silently overwritten.
    const offersByModel = new Map<string, Offer[]>();
    for (const o of veniceOffers) {
        const arr = offersByModel.get(o.model) ?? [];
        arr.push(o);
        offersByModel.set(o.model, arr);
    }

    let created = 0;
    let patched = 0;
    let inSync = 0;
    let inactive = 0;
    let failed = 0;
    let capClears = 0;
    let skippedBroken = 0;
    let deferred = 0;

    for (const m of models) {
        // `marketplaceName` is Surplus's canonical model identifier — matches the buyer-facing
        // markets endpoint's `model` field, matches the `model` field on existing Offer rows.
        // (Surplus's old discover response had a plain `model` field; they migrated to
        // marketplaceName at some point — caught during the first live launch.)
        const modelId = m.marketplaceName;
        // Discover occasionally returns entries with no marketplace identifier
        // (observed live 2026-06-11: 3 nulls). Surplus rejects "null" as a model
        // string — skip instead of burning a doomed create per reconcile.
        if (!modelId) {
            console.log(`  ! skipping discover entry with null marketplaceName`);
            continue;
        }
        const matches = offersByModel.get(modelId) ?? [];
        const active = matches.filter((o) => o.active);
        const inactiveMatches = matches.filter((o) => !o.active);

        try {
            if (active.length === 0) {
                if (inactiveMatches.length > 0) {
                    console.log(
                        `  ! ${modelId}  (${inactiveMatches.length} inactive offer(s) on Surplus — not auto-reactivated)`,
                    );
                    inactive += inactiveMatches.length;
                    continue;
                }
                if (STRUCTURALLY_BROKEN.test(modelId)) {
                    skippedBroken++;
                    continue;
                }
                if (created >= MAX_CREATES_PER_RUN) {
                    deferred++;
                    continue;
                }
                await createOffer(sellerKey, {
                    model: modelId,
                    api_key: env.veniceApiKey,
                    seller_base_url: VENICE_BASE_URL,
                    ...want,
                });
                console.log(`  + ${modelId}  (created)`);
                created++;
            } else {
                if (active.length > 1) {
                    console.log(
                        `  ⚠ ${modelId}  has ${active.length} active offers — reconciling all of them`,
                    );
                }
                for (const offer of active) {
                    const {patch, drift, clearsCap} = computeDrift(offer, want);
                    if (drift.length === 0) {
                        inSync++;
                        continue;
                    }
                    const updated = await patchOffer(sellerKey, offer.id, patch);
                    // Self-verify: recompute drift against the returned offer. Catches Surplus
                    // silently ignoring null cap-clears, normalizing values, or otherwise not
                    // applying the patch as we intended.
                    const recheck = computeDrift(updated, want);
                    if (recheck.drift.length > 0) {
                        console.error(
                            `  ✗ ${modelId} [${offer.id}]  PATCH didn't take effect — remaining drift:`,
                        );
                        for (const d of recheck.drift) console.error(`      ${d}`);
                        failed++;
                    } else {
                        console.log(`  ~ ${modelId} [${offer.id}]  (${drift.join(", ")})`);
                        patched++;
                        if (clearsCap) capClears++;
                    }
                    await new Promise((r) => setTimeout(r, 2100)); // rate-limit inside loop too
                }
                if (inactiveMatches.length > 0) {
                    console.log(
                        `  ! ${modelId}  (${inactiveMatches.length} additional inactive offer(s) untouched)`,
                    );
                    inactive += inactiveMatches.length;
                }
            }
        } catch (e) {
            console.error(`  ✗ ${modelId}: ${(e as Error).message}`);
            failed++;
        }
        await new Promise((r) => setTimeout(r, 2100));
    }

    // Detect stale offers: active Venice-backed offers for models that Venice no longer surfaces
    // via discovery. These are still routable on Surplus with whatever payout/caps they had set
    // last — but the reconciler can't safely deduce intent for an unknown model, so we just warn.
    const discoveredModels = new Set(models.map((m) => m.marketplaceName));
    const stale = veniceOffers.filter((o) => o.active && !discoveredModels.has(o.model));
    if (stale.length > 0) {
        console.warn(`\n⚠ ${stale.length} active Venice offer(s) for models no longer in Venice's discovery catalog:`);
        for (const o of stale) {
            console.warn(
                `  - ${o.model} [${o.id}]  payout=${o.payout_address ?? "—"} multiplier=${o.cost_multiplier ?? "—"}`,
            );
        }
        console.warn(`These were NOT reconciled. Review on Surplus and deactivate if no longer wanted.`);
    }

    console.log(
        `\nDone. created=${created} patched=${patched} in-sync=${inSync} inactive=${inactive} stale=${stale.length} failed=${failed}`
        + ` skipped-broken=${skippedBroken} deferred=${deferred}`,
    );
    if (deferred > 0) {
        console.log(
            `  (${deferred} unlisted model(s) deferred — create budget is ${MAX_CREATES_PER_RUN}/run; they drain over the coming daily reconciles)`,
        );
    }
    if (capClears > 0) {
        console.warn(
            `\n⚠ ${capClears} patch(es) sent explicit null to clear a cap. PATCHes were re-verified — drift would have been caught — but the underlying semantic remains undocumented at Surplus's end.`,
        );
    }
    console.log(`Settlement payout_address: ${env.vaultAddress}`);

    if (failed > 0) {
        console.error(`\n${failed} reconciliation(s) failed. Exiting non-zero.`);
        process.exit(1);
    }
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
