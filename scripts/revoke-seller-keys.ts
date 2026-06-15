/**
 * One-shot maintenance: revoke stale Surplus seller API keys.
 *
 * Why this exists: Surplus caps a wallet at 25 ACTIVE seller keys. Every authenticate() call mints
 * a fresh key (SIWE), and historically those keys never expired — so the hourly pricer + weekly
 * register-seller filled the cap within ~a day, after which EVERY seller auth started failing with
 *   429 "Maximum 25 active seller keys per wallet. Revoke an existing key first."
 * which silently killed pricing/reconciliation.
 *
 * The recurring fix is in lib/surplus.ts: authenticate() now sets a 1h expires_at so keys
 * self-clean. This script clears the existing backlog (and can be re-run any time as a safety net).
 *
 * Default behaviour: keep the N most-recently-created active keys, revoke the rest. This avoids
 * yanking a key a currently-running cron tick might be mid-use. Set KEEP=0 to revoke ALL active keys.
 *
 * Dry-run by default — prints what it WOULD revoke. Pass --apply (or APPLY=1) to actually revoke.
 *
 * Run:
 *   railway run npx tsx revoke-seller-keys.ts            # dry run
 *   railway run npx tsx revoke-seller-keys.ts --apply    # actually revoke
 *   KEEP=0 railway run npx tsx revoke-seller-keys.ts --apply   # nuke all active keys
 */
import {listSellerKeys, revokeSellerKey} from "./lib/surplus.js";

const APPLY = process.argv.includes("--apply") || process.env.APPLY === "1";
const KEEP = Number(process.env.KEEP ?? "2"); // keep the 2 newest active keys by default

async function main() {
    const keys = await listSellerKeys();
    const active = keys.filter((k) => !k.revoked).sort((a, b) => b.created_at - a.created_at);
    console.log(`Seller keys: ${keys.length} total, ${active.length} active (cap is 25).`);
    console.log(`Keeping the ${KEEP} newest active key(s); revoking the rest.\n`);

    const toRevoke = active.slice(KEEP);
    if (toRevoke.length === 0) {
        console.log("Nothing to revoke. ✓");
        return;
    }

    for (const k of toRevoke) {
        const age = ((Date.now() - k.created_at) / 3_600_000).toFixed(1);
        const tag = APPLY ? "REVOKING" : "would revoke";
        console.log(`  ${tag}: ${k.key_prefix}… (id ${k.id.slice(0, 8)}, age ${age}h, last_used ${k.last_used_at ? new Date(k.last_used_at).toISOString() : "never"})`);
        if (APPLY) {
            await revokeSellerKey(k.id);
            // Each revoke = a fresh challenge + a DELETE (2 calls). Surplus also throttles the
            // challenge endpoint ("Please slow down"), so pace well clear of that. lib/surplus.ts
            // call() additionally retries transient 429s, but pacing avoids tripping them at all.
            await new Promise((r) => setTimeout(r, 2500));
        }
    }

    if (!APPLY) {
        console.log(`\nDRY RUN — would revoke ${toRevoke.length} key(s). Re-run with --apply to do it.`);
    } else {
        const after = (await listSellerKeys()).filter((k) => !k.revoked).length;
        console.log(`\nDone. Revoked ${toRevoke.length}. Active keys now: ${after}.`);
    }
}

main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
});
