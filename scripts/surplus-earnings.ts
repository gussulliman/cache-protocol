/**
 * scripts/surplus-earnings.ts — RECONCILE Surplus-reported earnings vs on-chain receipts.
 *
 * Answers "is Surplus paying us everything we earned?" It pulls the seller
 * earnings endpoint and compares its *confirmed* (settled-on-chain) figure to
 * the USDC that actually landed on the vault, then surfaces any
 * *total − confirmed* gap — i.e. inference we earned but were never paid for
 * on-chain. Per marketplace/settlement.md, failed settlements queue in
 * `pending_settlements`, retry up to 5×, then go `permanently_failed`; the
 * seller is NOT paid on-chain until a settlement succeeds, so that gap is the
 * exact thing worth chasing.
 *
 * READ-ONLY. The only side effect is minting a short-lived (1h TTL) seller key
 * when authenticating via the operator wallet (skipped entirely if you pass
 * SI_SELLER_KEY).
 *
 * Auth — two ways:
 *   • Fast / minimal secrets (recommended for a local one-off):
 *       SI_SELLER_KEY=si_seller_…  [SURPLUS_BASE_URL=https://www.surplusintelligence.ai]
 *   • Full operator env (how cron runs it):
 *       OPERATOR_PRIVATE_KEY + SURPLUS_BASE_URL (+ the other vars lib/env.ts requires)
 *       → SIWE-authenticates the operator wallet for you.
 *
 * On-chain side is read from our own public dashboard API (no auth needed):
 *   ONCHAIN_STATS_URL=https://cache.puttowork.co   (default)
 *
 * Run:  npm run surplus-earnings
 */
import "dotenv/config";

const SURPLUS_BASE = (process.env.SURPLUS_BASE_URL || "https://www.surplusintelligence.ai").replace(/\/$/, "");
const ONCHAIN_STATS_BASE = (process.env.ONCHAIN_STATS_URL || "https://cache.puttowork.co").replace(/\/$/, "");
const USDC_DECIMALS = 6;

type AnyRec = Record<string, unknown>;

/**
 * Flatten every numeric (or numeric-string) leaf into a lowercased-key map so we
 * can find figures regardless of whether Surplus nests them under summary/totals/
 * data. Arrays are skipped so per-transaction amounts don't clobber the totals.
 */
function flattenNumbers(obj: unknown, out = new Map<string, number>(), depth = 0): Map<string, number> {
    if (!obj || typeof obj !== "object" || Array.isArray(obj) || depth > 4) return out;
    for (const [k, v] of Object.entries(obj as AnyRec)) {
        if (typeof v === "number") out.set(k.toLowerCase(), v);
        else if (typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v))) out.set(k.toLowerCase(), Number(v));
        else if (v && typeof v === "object" && !Array.isArray(v)) flattenNumbers(v, out, depth + 1);
    }
    return out;
}

function pick(map: Map<string, number>, candidates: string[]): number | undefined {
    for (const c of candidates) {
        const v = map.get(c.toLowerCase());
        if (v !== undefined) return v;
    }
    return undefined;
}

async function getJson(
    url: string,
    headers: Record<string, string> = {},
): Promise<{ok: boolean; status: number; body: unknown}> {
    const res = await fetch(url, {headers: {"Content-Type": "application/json", ...headers}});
    const text = await res.text();
    let body: unknown = text;
    try {
        body = text ? JSON.parse(text) : null;
    } catch {
        /* leave as raw text */
    }
    return {ok: res.ok, status: res.status, body};
}

async function resolveSellerKey(): Promise<{key: string; source: string}> {
    const direct = process.env.SI_SELLER_KEY;
    if (direct && direct.length > 0) return {key: direct, source: "SI_SELLER_KEY env"};
    // Defer this import: lib/env.ts validates OPERATOR_PRIVATE_KEY (and friends) at module load,
    // so importing it eagerly would break the SI_SELLER_KEY-only fast path.
    const {authenticate} = await import("./lib/surplus.js");
    const key = await authenticate();
    return {key, source: "fresh SIWE via OPERATOR_PRIVATE_KEY"};
}

function fmtUsd(n: number | undefined): string {
    if (n === undefined || Number.isNaN(n)) return "?";
    return `$${n.toLocaleString("en-US", {minimumFractionDigits: 2, maximumFractionDigits: 6})}`;
}

function indent(s: string, n: number): string {
    const pad = " ".repeat(n);
    return s.split("\n").map((l) => pad + l).join("\n");
}

async function main() {
    console.log(`cache. — Surplus earnings reconciliation @ ${new Date().toISOString()}`);
    console.log(`  Surplus:  ${SURPLUS_BASE}`);
    console.log(`  On-chain: ${ONCHAIN_STATS_BASE}/api/onchain-stats`);
    console.log("");

    // ---- 1. Seller key ----
    console.log("[1/3] Authenticating…");
    const {key: sellerKey, source} = await resolveSellerKey();
    console.log(`  ✓ seller key ${sellerKey.slice(0, 16)}… (${source})`);

    // ---- 2. Surplus earnings ----
    console.log("\n[2/3] GET /api/inference/sellers/earnings");
    const earn = await getJson(`${SURPLUS_BASE}/api/inference/sellers/earnings?limit=100&offset=0`, {
        Authorization: `Bearer ${sellerKey}`,
    });
    if (!earn.ok) {
        const detail = typeof earn.body === "string" ? earn.body : JSON.stringify(earn.body);
        console.log(`  ✗ HTTP ${earn.status}: ${detail}`);
        console.log("    (401 = bad/expired key; 403 = wrong key type; 404 = not enabled for this account)");
        process.exitCode = 1;
        return;
    }
    console.log("  raw response:");
    console.log(indent(JSON.stringify(earn.body, null, 2), 4));

    const nums = flattenNumbers(earn.body);
    const totalEarned = pick(nums, ["total_earned", "totalearned", "total", "earned_total", "lifetime_earned", "earned"]);
    const confirmedEarned = pick(nums, ["confirmed_earned", "confirmedearned", "confirmed", "settled", "settled_earned", "paid"]);
    const tokens = pick(nums, ["total_tokens", "totaltokens", "tokens_served", "total_tokens_served", "tokens"]);
    const body = (earn.body ?? {}) as AnyRec;
    const txns = (Array.isArray(body.transactions) && body.transactions)
        || (Array.isArray(body.recent_transactions) && body.recent_transactions)
        || [];

    console.log("\n  parsed (⚠ units ASSUMED USD — confirm against raw above):");
    console.log(`    total earned     : ${fmtUsd(totalEarned)}`);
    console.log(`    confirmed earned : ${fmtUsd(confirmedEarned)}`);
    console.log(`    tokens served    : ${tokens ?? "?"}`);
    console.log(`    transactions     : ${(txns as unknown[]).length} row(s)`);

    // ---- 3. On-chain truth ----
    console.log("\n[3/3] On-chain USDC inflows to vault (via dashboard API)");
    const stats = await getJson(`${ONCHAIN_STATS_BASE}/api/onchain-stats`);
    let onchainGross: number | undefined;
    const sb = stats.body as AnyRec | undefined;
    if (stats.ok && sb && Array.isArray(sb.inflows)) {
        const atoms = (sb.inflows as Array<{value: string}>).reduce((s, i) => s + BigInt(i.value), 0n);
        onchainGross = Number(atoms) / 10 ** USDC_DECIMALS;
        console.log(`  ✓ ${(sb.inflows as unknown[]).length} payments, gross ${fmtUsd(onchainGross)}`);
    } else {
        console.log(`  ⚠ could not read inflows (HTTP ${stats.status}) — skipping the on-chain leg`);
    }

    // ---- Reconcile ----
    console.log("\n=== RECONCILE ===");
    if (confirmedEarned !== undefined && onchainGross !== undefined) {
        const d = confirmedEarned - onchainGross;
        const ratio = onchainGross > 0 ? confirmedEarned / onchainGross : 0;
        console.log(`  Surplus confirmed earned : ${fmtUsd(confirmedEarned)}`);
        console.log(`  On-chain gross inflows   : ${fmtUsd(onchainGross)}`);
        console.log(`  delta                    : ${fmtUsd(d)}  ${Math.abs(d) < 0.01 ? "✓ match" : "⚠ MISMATCH — investigate"}`);
        if (ratio > 100 || (ratio > 0 && ratio < 0.01)) {
            console.log("  note: figures differ by a large factor — Surplus value is likely in a different unit");
            console.log("        (e.g. micro-USD or USDC atoms). Re-scale from the raw response above.");
        }
    } else {
        console.log("  (need both Surplus confirmed-earned and on-chain gross to reconcile — see raw output)");
    }
    if (totalEarned !== undefined && confirmedEarned !== undefined) {
        const pending = totalEarned - confirmedEarned;
        const flag = pending > 0.01
            ? "⚠ earned but NOT yet settled on-chain — chase pending_settlements"
            : "✓ nothing pending";
        console.log(`  Surplus pending (total−confirmed): ${fmtUsd(pending)}  ${flag}`);
    }
}

main().catch((e) => {
    console.error("\nFatal:", e instanceof Error ? e.message : e);
    process.exit(1);
});
