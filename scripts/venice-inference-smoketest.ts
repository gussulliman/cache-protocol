/**
 * Smoke test: does our vault's Venice key actually WORK for inference?
 *
 * This exercises the exact path that was failing — the "we can't use our DIEM
 * for any inference, every call 402s" bug that Venice attributed to a
 * cache-busting issue on their side and submitted a PR to fix. None of our
 * other scripts hit this path: generate-venice-key (key issuance), register-seller
 * (model discovery via Surplus), and venice-status (rate_limits) are all metadata
 * calls that never debit DIEM. The real inference call only ever runs buyer-side
 * through Surplus's router in production — so to test Venice's fix directly, we
 * make one ourselves here.
 *
 * Two phases:
 *   1. READ-ONLY (always runs): GET /api_keys/rate_limits to confirm we actually
 *      have spend authority THIS epoch. If access isn't permitted or DIEM balance
 *      is 0, that's the (expected, self-inflicted) epoch-boundary case — NOT the
 *      cache bug — and we stop, because an inference call would 402 for the wrong
 *      reason. Also GET /models to pick a cheap model to test against.
 *   2. SPEND (only with `--call`): POST /chat/completions with max_tokens:1.
 *      Cost is a fraction of a cent of the DAILY ALLOWANCE — staked DIEM principal
 *      is untouched. The `--call` flag is the explicit go-ahead to spend.
 *
 * Verdict:
 *   - HTTP 200 + a completion  => ✅ FIXED. DIEM was debited for inference.
 *   - HTTP 402 "Insufficient ... balance" DESPITE phase 1 passing => ❌ STILL BROKEN
 *     (the cache bug — report request/response back to Venice).
 *   - anything else => ⚠️ inconclusive, prints the raw status + body.
 *
 * Run (against Railway's live env, where the real VENICE_API_KEY lives):
 *   railway run --service cache npx tsx venice-inference-smoketest.ts          # read-only
 *   railway run --service cache npx tsx venice-inference-smoketest.ts --call   # + the 1-token call
 *
 * Optional: VENICE_TEST_MODEL=<id> to pin the model (else we auto-pick the
 * cheapest text model from /models).
 */
import {env, VENICE_BASE_URL} from "./lib/env.js";

const DO_CALL = process.argv.includes("--call") || process.env.CONFIRM_SPEND === "1";

type RateLimits = {
    data: {
        accessPermitted: boolean;
        apiTier?: {id: string; isCharged: boolean};
        balances?: {USD?: number; DIEM?: number};
        nextEpochBegins?: string;
    };
};

type ModelsResponse = {
    data: Array<{
        id: string;
        type?: string;
        model_spec?: {
            pricing?: {input?: {usd?: number}; output?: {usd?: number}} & Record<string, unknown>;
            capabilities?: Record<string, unknown>;
        };
    }>;
};

function bearer(): HeadersInit {
    return {Authorization: `Bearer ${env.veniceApiKey}`};
}

async function getRateLimits(): Promise<RateLimits["data"]> {
    const res = await fetch(`${VENICE_BASE_URL}/api_keys/rate_limits`, {headers: bearer()});
    if (!res.ok) {
        throw new Error(`rate_limits -> ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
    }
    return ((await res.json()) as RateLimits).data;
}

/** Pick a cheap text model to test against. Env override wins. */
async function pickModel(): Promise<string> {
    if (process.env.VENICE_TEST_MODEL) return process.env.VENICE_TEST_MODEL;
    const res = await fetch(`${VENICE_BASE_URL}/models`, {headers: bearer()});
    if (!res.ok) {
        throw new Error(`models -> ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
    }
    const {data} = (await res.json()) as ModelsResponse;
    const text = data.filter((m) => (m.type ?? "text") === "text");
    const pool = text.length > 0 ? text : data;
    // Sort by input price ascending when pricing is present; fall back to first.
    const priced = pool
        .map((m) => ({id: m.id, price: m.model_spec?.pricing?.input?.usd ?? Number.POSITIVE_INFINITY}))
        .sort((a, b) => a.price - b.price);
    if (priced.length === 0) throw new Error("no models returned by Venice /models");
    return priced[0].id;
}

async function chatOnce(model: string) {
    const res = await fetch(`${VENICE_BASE_URL}/chat/completions`, {
        method: "POST",
        headers: {...bearer(), "Content-Type": "application/json"},
        body: JSON.stringify({
            model,
            messages: [{role: "user", content: "ping"}],
            max_tokens: 1,
        }),
    });
    const body = await res.text();
    return {status: res.status, ok: res.ok, body};
}

async function main() {
    console.log(`Venice inference smoke test @ ${new Date().toISOString()}`);
    console.log(`  Base: ${VENICE_BASE_URL}`);
    console.log(`  Key:  ${env.veniceApiKey.slice(0, 6)}…${env.veniceApiKey.slice(-4)}\n`);

    // ---- Phase 1: read-only gate ----
    console.log("[1/2] Checking spend authority (read-only)...");
    const rl = await getRateLimits();
    const permitted = rl.accessPermitted === true;
    const diem = rl.balances?.DIEM ?? 0;
    const usd = rl.balances?.USD ?? 0;
    console.log(`      accessPermitted: ${permitted ? "✅ YES" : "❌ NO"}`);
    console.log(`      spendable this epoch: $${usd} / ${diem} DIEM`);
    if (rl.apiTier) console.log(`      tier: ${rl.apiTier.id} (charged: ${rl.apiTier.isCharged})`);
    if (rl.nextEpochBegins) console.log(`      next epoch: ${rl.nextEpochBegins}`);

    if (!permitted || (diem <= 0 && usd <= 0)) {
        console.log("\n⛔ No spend authority this epoch — this is the EPOCH-BOUNDARY case,");
        console.log("   not the cache bug. An inference call would 402 for the wrong reason.");
        console.log("   Wait for the next epoch (see `next epoch` above) and re-run.");
        process.exit(2);
    }

    const model = await pickModel();
    console.log(`\n      test model: ${model}`);

    if (!DO_CALL) {
        console.log("\n[2/2] SKIPPED — read-only mode.");
        console.log("      Spend authority looks good. To run the actual 1-token inference");
        console.log("      call (the definitive test, costs a fraction of a cent), re-run with:");
        console.log("        railway run --service cache npx tsx venice-inference-smoketest.ts --call");
        return;
    }

    // ---- Phase 2: one real inference call (spends a sliver of allowance) ----
    console.log("\n[2/2] Making ONE max_tokens:1 inference call...");
    const r = await chatOnce(model);
    console.log(`      HTTP ${r.status}`);
    console.log(`      body: ${r.body.slice(0, 400)}`);

    console.log("");
    if (r.ok) {
        console.log("✅ FIXED — Venice accepted the inference and debited our DIEM allowance.");
        console.log("   The cache-busting bug is resolved. The buyer→Surplus→Venice path should work.");
    } else if (r.status === 402 || /insufficient/i.test(r.body)) {
        console.log("❌ STILL BROKEN — 402 / insufficient balance DESPITE having spend authority.");
        console.log("   Spend authority was confirmed in phase 1, so this is the cache bug, not the epoch.");
        console.log("   Send the request (model + max_tokens:1) and this response back to Venice.");
        process.exit(1);
    } else {
        console.log(`⚠️  INCONCLUSIVE — unexpected HTTP ${r.status}. See body above.`);
        process.exit(3);
    }
}

main().catch((e) => {
    console.error("\n" + (e instanceof Error ? e.message : String(e)));
    process.exit(1);
});
