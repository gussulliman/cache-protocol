/**
 * Diagnostic: print Venice API access status for our key.
 *
 * Shows whether we have spend authority right now, what tier we're on, how
 * much DIEM we can spend in this epoch, when the next epoch starts, and
 * which models we have rate-limit configs for.
 *
 * Useful when:
 *   - You're getting "Insufficient USD or Diem balance" on every call and
 *     wondering if it's a per-call issue or a global allowance issue
 *   - You just bumped the vault's staked balance and want to confirm Venice
 *     has recognised the new amount (after the next midnight UTC epoch)
 *   - You're investigating why register-seller's Surplus-side validation
 *     calls are 402'ing
 *
 * Background: Venice meters DIEM consumption per "epoch" — currently a
 * midnight-UTC-boundary 24h window. The spendable DIEM in an epoch is
 * snapshotted at the epoch boundary against the staked balance at that
 * moment. Staking mid-epoch does NOT raise that epoch's allowance —
 * it only takes effect from the next midnight UTC.
 *
 * This was caught the hard way during the v0 launch: deposited 0.5 DIEM
 * mid-epoch, expected $0.50/day immediately, got 0 across the board until
 * the next epoch boundary.
 *
 * Run:  npm run venice-status
 *       or:  railway run --service cache npm run venice-status
 */
import {env} from "./lib/env.js";

type RateLimitsResponse = {
    data: {
        accessPermitted: boolean;
        apiTier?: {id: string; isCharged: boolean};
        balances?: {USD?: number; DIEM?: number};
        keyExpiration?: string | null;
        nextEpochBegins?: string;
        rateLimits?: Array<{
            apiModelId: string;
            rateLimits: Array<{amount: number; type: string}>;
        }>;
    };
};

async function main() {
    const res = await fetch("https://api.venice.ai/api/v1/api_keys/rate_limits", {
        headers: {Authorization: `Bearer ${env.veniceApiKey}`},
    });
    if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`Venice rate_limits -> ${res.status}: ${body.slice(0, 200)}`);
    }
    const json = (await res.json()) as RateLimitsResponse;
    const d = json.data;

    console.log(`Venice API status @ ${new Date().toISOString()}\n`);

    const ok = d.accessPermitted === true;
    console.log(`  Access permitted right now:  ${ok ? "✅ YES" : "❌ NO"}`);

    if (d.apiTier) {
        console.log(`  API tier:                    ${d.apiTier.id} (charged: ${d.apiTier.isCharged})`);
    }
    if (d.balances) {
        console.log(`  Spendable USD this epoch:    $${d.balances.USD ?? 0}`);
        console.log(`  Spendable DIEM this epoch:   ${d.balances.DIEM ?? 0} DIEM`);
    }
    if (d.nextEpochBegins) {
        const next = new Date(d.nextEpochBegins);
        const msUntil = next.getTime() - Date.now();
        const h = Math.floor(msUntil / 3_600_000);
        const m = Math.floor((msUntil % 3_600_000) / 60_000);
        console.log(`  Next epoch begins:           ${d.nextEpochBegins}  (in ${h}h ${m}m)`);
    }
    if (d.keyExpiration !== undefined) {
        console.log(`  Key expiration:              ${d.keyExpiration ?? "never"}`);
    }

    const rl = d.rateLimits ?? [];
    console.log(`\n  ${rl.length} models with rate-limit configs.`);

    const families = ["claude", "gpt", "kimi", "deepseek", "qwen", "llama", "gemini"];
    for (const f of families) {
        const count = rl.filter((r) => r.apiModelId.toLowerCase().includes(f)).length;
        if (count > 0) console.log(`    ${f.padEnd(10)} ${count} models`);
    }

    if (!ok) {
        console.log("");
        console.log("⚠️  Access not permitted right now. Most likely causes:");
        console.log("   (a) Staked DIEM at last epoch boundary was 0 (deposited mid-epoch).");
        console.log("       Fix: wait for nextEpochBegins above.");
        console.log("   (b) Daily allowance already consumed.");
        console.log("       Fix: wait for the next epoch.");
        console.log("   (c) API key revoked or expired.");
        console.log("       Fix: re-run `npm run generate-venice-key` and update env.");
    }
}

main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
});
