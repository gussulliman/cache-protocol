/**
 * ┌──────────────────────────────────────────────────────────────────────────┐
 * │  ⛔  DO NOT RUN LIVE — UNVERIFIED WRITE PATH + ON-CHAIN PREREQUISITES        │
 * │                                                                            │
 * │  This script provisions cache as an **API-proxy provider** on the AntSeed    │
 * │  marketplace node, pointing at Venice inference. It WRITES to the local       │
 * │  AntSeed node's seller surface (whose HTTP schema is INFERRED, not published)│
 * │  and, to actually sell, the on-chain seller — the CacheSellerDelegation       │
 * │  CONTRACT — must hold an ERC-8004 agent identity and a USDC stake ≥ 10 USDC  │
 * │  on AntseedStaking (VERIFIED prereqs). Run `--dry-run` first (prints the      │
 * │  exact plan, sends nothing). Deploy + register the seller path first          │
 * │  (LAUNCH_RUNBOOK Part 13) before any live provision.                          │
 * └──────────────────────────────────────────────────────────────────────────┘
 *
 * Idempotent reconciler — mirrors register-seller.ts's division of authority:
 *   - register-antseed (this) owns offer EXISTENCE + caps + payout + active.
 *   - pricer.ts owns ongoing PRICE (P25 undercut each tick). We therefore do NOT
 *     reconcile absolute prices here — otherwise the two would fight.
 *
 * For each Venice model we want to sell, ensure an api-proxy offer exists on the node
 * with the intended caps + settlement recipient; create missing, patch drift, leave
 * matches. AntSeed settles in USDC on Base, so revenue flows through the existing
 * harvest() USDC→DIEM swap — no payout-token redesign (unlike carpe-diem).
 *
 * Seller path (CORRECTED 2026-06-06 — see ANTSEED_SPEC.md (a)): the on-chain
 * AntSeed seller is the **`CacheSellerDelegation` contract** (an immutable
 * contract address), NOT an operator EOA. The contract inherits
 * `AntseedSellerDelegation`; the operator EOA is only a tx-signer (`isOperator`).
 * USDC settlements land on the contract and are forwarded **atomically to the
 * immutable vault address** — there is no hot-wallet seller and no sweep cron.
 * (The earlier "sell from an operator EOA and SWEEP into the vault" plan was based
 * on a misread that the seller's signature was verified — it is not; only the
 * buyer's. That plan is shelved.) This script does NOT manage the seller path; it
 * only reconciles OFFER PRICING via the node API. The `payout_address` recorded
 * below is the vault — now the actual settlement destination via the façade.
 *
 * Usage:
 *   npm run register-antseed -- --dry-run    # prints the plan, sends nothing
 *   npm run register-antseed                 # live (keep DO NOT RUN until tested)
 *
 * Required env (in addition to base .env):
 *   ANTSEED_BASE_URL   the AntSeed node control root (e.g. http://localhost:8377)
 *   ANTSEED_MODELS     optional comma-separated model allow-list; if unset, discovers
 *                      Venice's catalog via GET {VENICE_BASE_URL}/models
 */
import {env, VENICE_BASE_URL} from "./lib/env.js";
import {account} from "./lib/viem.js";
import {
    antseedConfigured,
    listOffers,
    createOffer,
    patchOfferConfig,
    ANTSEED_CONTRACTS,
    ANTSEED_MIN_SELLER_STAKE_USDC,
    ANTSEED_UPSTREAM_BASE_URL,
    type AntseedOffer,
    type PatchOfferConfigInput,
} from "./lib/antseed.js";

const DRY_RUN = process.argv.includes("--dry-run");

type IntendedConfig = {
    cap_daily_usd?: number;
    payout_address: string;
};

function intended(): IntendedConfig {
    return {
        cap_daily_usd: env.capDailyUsd,
        // Settlement destination. The on-chain seller is the CacheSellerDelegation
        // contract, which forwards USDC atomically to this immutable vault address.
        payout_address: env.vaultAddress,
    };
}

/** Discover Venice's model catalog (read-only). Used when ANTSEED_MODELS is unset. */
async function discoverVeniceModels(): Promise<string[]> {
    const res = await fetch(`${VENICE_BASE_URL}/models`, {
        headers: {Authorization: `Bearer ${env.veniceApiKey}`},
    });
    if (!res.ok) {
        throw new Error(`Venice GET /models -> ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
    const json = (await res.json()) as {data?: Array<{id: string}>};
    return (json.data ?? []).map((m) => m.id).filter(Boolean);
}

function intendedModels(): Promise<string[]> {
    const fromEnv = process.env.ANTSEED_MODELS;
    if (fromEnv) {
        return Promise.resolve(fromEnv.split(",").map((s) => s.trim()).filter(Boolean));
    }
    return discoverVeniceModels();
}

/** Compute caps/payout drift between an existing offer and intended config. */
function computeDrift(offer: AntseedOffer, want: IntendedConfig): {patch: PatchOfferConfigInput; drift: string[]} {
    const patch: PatchOfferConfigInput = {};
    const drift: string[] = [];
    const offerCap = offer.cap_daily_usd ?? null;
    const wantCap = want.cap_daily_usd ?? null;
    if (offerCap !== wantCap) {
        patch.cap_daily_usd = wantCap;
        drift.push(`cap_daily_usd ${offerCap ?? "—"} -> ${wantCap ?? "—"}`);
    }
    const wantPayout = want.payout_address.toLowerCase();
    if ((offer.payout_address ?? "").toLowerCase() !== wantPayout) {
        patch.payout_address = want.payout_address;
        drift.push(`payout_address ${offer.payout_address ?? "—"} -> ${want.payout_address}`);
    }
    return {patch, drift};
}

async function main() {
    if (!antseedConfigured()) {
        console.error("ANTSEED_BASE_URL is not set. See scripts/lib/ANTSEED_SPEC.md.");
        process.exit(1);
    }

    const wallet = account.address;
    const want = intended();

    console.log("AntSeed api-proxy provider reconcile\n");
    console.log(`  node base URL  : ${process.env.ANTSEED_BASE_URL}`);
    console.log(`  operator EOA   : ${wallet}   ← tx-signer only (isOperator); NOT the seller`);
    console.log(`  upstream       : ${ANTSEED_UPSTREAM_BASE_URL} (Venice api-proxy)`);
    console.log(`  payout target  : ${want.payout_address}   ← vault (USDC routed via CacheSellerDelegation façade)`);
    console.log(`  daily cap      : ${want.cap_daily_usd ?? "—"}`);
    console.log("\n  on-chain prerequisites (VERIFIED from AntSeed source — bound to the");
    console.log("  CacheSellerDelegation CONTRACT address, not the operator EOA):");
    console.log(`    • ERC-8004 agent identity on ${ANTSEED_CONTRACTS.identityRegistry}`);
    console.log(`    • USDC stake ≥ ${Number(ANTSEED_MIN_SELLER_STAKE_USDC) / 1e6} on AntseedStaking ${ANTSEED_CONTRACTS.staking}`);
    console.log(`    • protocol fee: per-settlement, owner-mutable (read PLATFORM_FEE_BPS on-chain; 4% as of 2026-06-06)`);

    const models = await intendedModels();
    console.log(`\n  ${models.length} intended model(s): ${models.slice(0, 8).join(", ")}${models.length > 8 ? " …" : ""}`);

    if (DRY_RUN) {
        console.log("\n--- DRY RUN: nothing sent. Deploy CacheSellerDelegation + register the seller path first (LAUNCH_RUNBOOK Part 13). ---");
        return;
    }

    // ⛔ DO NOT RUN this live path until the node admin shape is live-tested and the
    // CacheSellerDelegation seller path is deployed + registered (LAUNCH_RUNBOOK
    // Part 13). The reconcile below is an idempotent create/patch loop mirroring
    // register-seller.ts.
    console.log("\n⚠️ Live reconcile — heed the DO NOT RUN banner. Reconciling…\n");

    const existing = await listOffers();
    const byModel = new Map<string, AntseedOffer[]>();
    for (const o of existing) {
        const arr = byModel.get(o.model) ?? [];
        arr.push(o);
        byModel.set(o.model, arr);
    }

    let created = 0;
    let patched = 0;
    let inSync = 0;
    let failed = 0;

    for (const model of models) {
        const matches = (byModel.get(model) ?? []).filter((o) => o.active);
        try {
            if (matches.length === 0) {
                await createOffer({
                    model,
                    provider_type: "api-proxy",
                    upstream_base_url: ANTSEED_UPSTREAM_BASE_URL,
                    api_key: env.veniceApiKey,
                    cap_daily_usd: want.cap_daily_usd,
                    payout_address: want.payout_address,
                });
                console.log(`  + ${model}  (created)`);
                created++;
            } else {
                for (const offer of matches) {
                    const {patch, drift} = computeDrift(offer, want);
                    if (drift.length === 0) {
                        inSync++;
                        continue;
                    }
                    await patchOfferConfig(offer.id, patch);
                    console.log(`  ~ ${model} [${offer.id}]  (${drift.join(", ")})`);
                    patched++;
                    await new Promise((r) => setTimeout(r, 2100));
                }
            }
        } catch (e) {
            console.error(`  ✗ ${model}: ${(e as Error).message}`);
            failed++;
        }
        await new Promise((r) => setTimeout(r, 2100));
    }

    console.log(`\nDone. created=${created} patched=${patched} in-sync=${inSync} failed=${failed}`);
    console.log(`Settlement: USDC on Base → CacheSellerDelegation (seller) → atomic forward to vault ${want.payout_address}`);
    if (failed > 0) process.exit(1);
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
