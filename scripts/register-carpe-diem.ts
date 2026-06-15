/**
 * @deprecated SHELVED 2026-06-06 (Angus reframe). carpe-diem is a managed-capacity
 * vault, not a seller-managed marketplace: we'd hand our Venice key over and
 * carpe-diem would price + sell our daily allowance and pay back 65% (35% take).
 * Per STRATEGY §11 we do not outsource our daily allowance to other people's vaults.
 * This onboarding script is retained but not part of any active flow — reconsider
 * only if carpe-diem becomes truly seller-managed (we set the price, we keep 100%
 * minus a flat marketplace fee). See AGENT_BACKLOG `CD-SHELVED`.
 *
 * ┌──────────────────────────────────────────────────────────────────────────┐
 * │  ⛔  DO NOT RUN — UNVERIFIED WRITE PATH (live-test required)                 │
 * │                                                                            │
 * │  This script performs a WRITE operation: it provisions a Venice API key      │
 * │  into carpe-diem's TEE via a wallet-signed POST /tee/provision. The request  │
 * │  SHAPE is verified against carpe-diem.xyz/docs/api (2026-06-06), but a few   │
 * │  details remain gaps (exact path mount prefix; how DIEM routes to the vault).│
 * │  Angus must live-test with --dry-run first, then resolve the payout-recipient│
 * │  decision (DIEM pays the SIGNING wallet, not a configurable address) before  │
 * │  a real provision. See scripts/lib/CARPE_DIEM_SPEC.md "Open gaps".          │
 * └──────────────────────────────────────────────────────────────────────────┘
 *
 * One-shot carpe-diem.xyz provider onboarding.
 *
 * VERIFIED MODEL (2026-06-06): carpe-diem is a marketplace with NO provider-priced
 * offer book. Onboarding is a single step — provision ONE Venice inference key into
 * the TEE. carpe-diem then prices and sells the aggregated capacity itself and pays
 * 65% of usage fees in DIEM to the wallet that signs this provisioning request.
 * There is nothing to "reconcile per model" (the old offer-reconciler premise was an
 * inferred API that does not exist — see CARPE_DIEM_SPEC.md and backlog CD-DIVERGE-1).
 *
 * ⚠️ Payout recipient = the signing wallet (account.address), NOT the vault. To route
 * DIEM into the vault, a sweep step is required afterwards. Decide that strategy first.
 *
 * Usage:
 *   npm run register-carpe-diem -- --dry-run   # prints the exact request, sends nothing
 *   npm run register-carpe-diem                # live provision (keep DO NOT RUN until tested)
 *   npm run register-carpe-diem -- --ram-only  # provision RAM-only (default is encrypted-at-rest)
 *
 * Required env vars (in addition to the base .env):
 *   CARPE_DIEM_BASE_URL        operator API root, e.g. https://carpe-diem.xyz/api/operator
 *   CARPE_DIEM_VENICE_API_KEY  a FRESH inference-only Venice key (NOT the Surplus key)
 */
import {account} from "./lib/viem.js";
import {buildProvisionMessage, provisionVeniceKey} from "./lib/carpe-diem.js";

const DRY_RUN = process.argv.includes("--dry-run");
const RAM_ONLY = process.argv.includes("--ram-only");
const PERSIST = !RAM_ONLY; // default: encrypted-at-rest so it survives reboots

function redact(key: string): string {
    if (key.length <= 8) return "****";
    return `${key.slice(0, 4)}…${key.slice(-2)} (${key.length} chars)`;
}

async function main() {
    if (!process.env.CARPE_DIEM_BASE_URL) {
        console.error("CARPE_DIEM_BASE_URL is not set. See scripts/lib/CARPE_DIEM_SPEC.md.");
        process.exit(1);
    }
    const veniceKey = process.env.CARPE_DIEM_VENICE_API_KEY;
    if (!veniceKey) {
        console.error("CARPE_DIEM_VENICE_API_KEY is not set. Provision a fresh inference-only Venice key.");
        process.exit(1);
    }

    const wallet = account.address;
    // Preview message uses the same template the client signs (live run re-stamps the timestamp).
    const previewMessage = buildProvisionMessage(wallet, Date.now());

    console.log("carpe-diem provider onboarding (provision one Venice key)\n");
    console.log(`  base URL       : ${process.env.CARPE_DIEM_BASE_URL}`);
    console.log(`  signing wallet : ${wallet}   ← DIEM payouts accrue HERE (not the vault)`);
    console.log(`  venice key     : ${redact(veniceKey)}`);
    console.log(`  persist        : ${PERSIST ? "true (encrypted-at-rest)" : "false (RAM-only)"}`);
    console.log("\n  POST /tee/provision body (signature omitted):");
    console.log("  " + JSON.stringify({apiKey: "<redacted>", message: previewMessage, persist: PERSIST}, null, 2).replace(/\n/g, "\n  "));

    if (DRY_RUN) {
        console.log("\n--- DRY RUN: nothing sent. Resolve the payout-recipient gap before a live run. ---");
        return;
    }

    console.log("\nProvisioning Venice key into carpe-diem TEE...");
    const res = await provisionVeniceKey(veniceKey, PERSIST);
    console.log(`  ✓ ${res.status}  provider=${res.provider} keyId=${res.keyId} persist=${res.persist}`);
    console.log("\nNext: verify the first DIEM payout lands on the signing wallet, then wire the sweep to the vault.");
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
