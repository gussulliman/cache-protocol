/**
 * grant-seller-permission.ts — produce Safe Transaction Builder JSON for the
 * SELLER-OPERATOR ERC-7715 grant.
 *
 * ⚠️ NOT the active grant path. Like the keeper grant, the real seller grant is
 * an OFF-CHAIN SIGNED delegation — see scripts/sign-permission.ts
 * (`npm run sign-permission`), which produces SELLER_PERMISSION_CONTEXT. This
 * script is retained to document the seller scope and feed verify-grants.ts.
 *
 * Same shape as grant-keeper-permission.ts, but the target is the
 * CacheSellerDelegation contract and the allowed methods are its four
 * lifecycle functions (reserve / topUp / settle / close). The session key can
 * drive AntSeed channel settlement (USDC → vault) and NOTHING else.
 *
 * Reads env + writes one JSON file under scripts/out/. No tx, no keys required.
 *
 * Env:
 *   SAFE_ADDRESS                     — granter (the vault owner Safe)
 *   SMART_ACCOUNT_ADDRESS            — Smart Account that owns the grant
 *   SESSION_KEY_ADDRESS              — 1Shot relayer EOA (delegate); placeholder OK
 *   CACHE_SELLER_DELEGATION_ADDRESS  — target (placeholder OK pre-deploy)
 *   EXPIRY_DAYS                      — grant lifetime in days (default 30, max 30)
 *
 * Run:  npm run grant-seller-permission
 */

import {writeFileSync, mkdirSync} from "node:fs";
import {dirname, join} from "node:path";
import {fileURLToPath} from "node:url";
import {
    createSellerDelegation,
    encodeForSafeTransactionBuilder,
    SELLER_SELECTORS,
    BASE_CHAIN_ID,
} from "./lib/smart-account.js";

const PLACEHOLDER = "0x000000000000000000000000000000000000dead";

// ── Deployed defaults (Base mainnet, 2026-06) ────────────────────────────────
// Real addresses, used when the env var is unset. Provenance:
//   SELLER   — contracts/broadcast/DeployCacheSellerDelegation.s.sol/8453/run-latest.json (block 47207008)
//   SAFE     — vault owner Safe; scripts/out/01-transfer-ownership.safe.json (operator-generated 2026-06-11)
//   SMART_ACCOUNT — MetaMask Hybrid DeleGator; scripts/out/02/04-*.safe.json + deploy-sa-live.ts
// SESSION_KEY has NO real default — 1Shot signup pending (ROADMAP 2a); the
// 0x…dead placeholder is unredeemable by construction, so signing it is inert.
const DEFAULT_SAFE = "0xC3E9EF0fE9C7FEfb20e8847eB280f5457Fa3aaE2";
const DEFAULT_SMART_ACCOUNT = "0x12f66323B50F10f51b1D69E1B9FcF1E6668d109A";
const DEFAULT_SELLER_DELEGATION = "0x1da1b8cA738635bB489b04A7395ec9859Ea6D31B";

function addr(name: string, fallback = PLACEHOLDER): {value: string; isPlaceholder: boolean} {
    const v = process.env[name];
    if (v && /^0x[0-9a-fA-F]{40}$/.test(v)) return {value: v, isPlaceholder: false};
    return {value: fallback, isPlaceholder: true};
}

function expiryDays(): number {
    const raw = process.env.EXPIRY_DAYS;
    const n = raw ? Number(raw) : 30;
    if (!Number.isFinite(n) || n <= 0) return 30;
    return Math.min(n, 30);
}

function main() {
    const safe = addr("SAFE_ADDRESS", DEFAULT_SAFE);
    const smartAccount = addr("SMART_ACCOUNT_ADDRESS", DEFAULT_SMART_ACCOUNT);
    const sessionKey = addr("SESSION_KEY_ADDRESS"); // 1Shot relayer EOA — no real default yet
    // CacheSellerDelegation deployed 2026-06-11 (Base block 47207008).
    const seller = addr("CACHE_SELLER_DELEGATION_ADDRESS", DEFAULT_SELLER_DELEGATION);
    const days = expiryDays();

    const delegation = createSellerDelegation({
        from: smartAccount.value,
        to: sessionKey.value,
        cacheSellerDelegationAddress: seller.value,
        expirySeconds: days * 24 * 60 * 60,
        chainId: BASE_CHAIN_ID,
    });

    const safeJson = encodeForSafeTransactionBuilder({
        delegation,
        safeAddress: safe.value,
        chainId: BASE_CHAIN_ID,
        name: "cache. seller-operator ERC-7715 grant",
        description: `Grant session key ${sessionKey.value} permission to call ONLY {reserve,topUp,settle,close} on CacheSellerDelegation ${seller.value} for ${days} days.`,
    });

    const here = dirname(fileURLToPath(import.meta.url));
    const outDir = join(here, "out");
    mkdirSync(outDir, {recursive: true});
    const outPath = join(outDir, "seller-permission-grant.safe.json");
    writeFileSync(outPath, JSON.stringify(safeJson, null, 2) + "\n");

    console.log("─".repeat(72));
    console.log("  cache. SELLER-OPERATOR permission grant — Safe Transaction Builder JSON");
    console.log("─".repeat(72));
    console.log(`  granter Safe        : ${safe.value}${safe.isPlaceholder ? "  ⚠ default (deployed)" : ""}`);
    console.log(`  Smart Account       : ${smartAccount.value}${smartAccount.isPlaceholder ? "  ⚠ default (deployed)" : ""}`);
    console.log(`  session key (1Shot) : ${sessionKey.value}${sessionKey.isPlaceholder ? "  ⚠ PLACEHOLDER — set SESSION_KEY_ADDRESS to the 1Shot relayer EOA and regenerate before signing" : ""}`);
    console.log(`  target seller       : ${seller.value}${seller.isPlaceholder ? "  ⚠ default (deployed 2026-06-11)" : ""}`);
    console.log(`  allowed methods     : ${SELLER_SELECTORS.join(", ")}`);
    console.log(`  expiry              : ${days} days`);
    console.log(`  caveats             : ${delegation.caveats.length} (target + methods + value≤0 + timestamp)`);
    console.log(`  DelegationManager   : ${safeJson.transactions[0].to}`);
    console.log("");
    console.log(`  → wrote ${outPath}`);
    console.log("  Import this into Safe{Wallet} → Apps → Transaction Builder, review, sign.");
    console.log("─".repeat(72));
}

main();
