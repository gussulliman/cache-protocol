/**
 * grant-keeper-permission.ts — produce Safe Transaction Builder JSON for the
 * KEEPER ERC-7715 grant.
 *
 * ⚠️ NOT the active grant path. The on-chain Smart Account (Hybrid DeleGator) is
 * owned by the OPERATOR EOA, not the Safe, so the real grant is an OFF-CHAIN
 * SIGNED delegation — see scripts/sign-permission.ts (`npm run sign-permission`),
 * which produces KEEPER_PERMISSION_CONTEXT for the 1Shot relayer to redeem. This
 * script is retained because it documents the exact keeper scope and feeds the
 * offline scope-checker verify-grants.ts.
 *
 * The human operator imports the emitted JSON into the Safe{Wallet} Transaction
 * Builder, reviews the decoded `delegate(...)` call, and signs it with the Safe
 * owners. That records a scoped, time-bounded permission letting the session key
 * (1Shot's relayer EOA) call ONLY `vault.harvest(uint256)` until expiry.
 *
 * This script READS env + WRITES one JSON file under scripts/out/. It sends no
 * transaction and needs no private keys — placeholders are fine for a dry pass.
 *
 * Env:
 *   SAFE_ADDRESS           — granter (the vault owner Safe)            [required-ish]
 *   SMART_ACCOUNT_ADDRESS  — Smart Account that owns the grant (delegator)
 *   SESSION_KEY_ADDRESS    — 1Shot relayer EOA (delegate); placeholder OK
 *   VAULT_ADDRESS          — target (cache. DIEM vault)
 *   EXPIRY_DAYS            — grant lifetime in days (default 30, max 30)
 *
 * Run:  npm run grant-keeper-permission
 */

import {writeFileSync, mkdirSync} from "node:fs";
import {dirname, join} from "node:path";
import {fileURLToPath} from "node:url";
import {
    createKeeperDelegation,
    encodeForSafeTransactionBuilder,
    BASE_CHAIN_ID,
} from "./lib/smart-account.js";

const PLACEHOLDER = "0x000000000000000000000000000000000000dead";

// ── Deployed defaults (Base mainnet, 2026-06) ────────────────────────────────
// Real addresses, used when the env var is unset. Provenance:
//   VAULT    — contracts/broadcast/DeployDiemVault.s.sol/8453/run-latest.json (block 46465429)
//   SAFE     — vault owner Safe; scripts/out/01-transfer-ownership.safe.json (operator-generated 2026-06-11)
//   SMART_ACCOUNT — MetaMask Hybrid DeleGator; scripts/out/02/04-*.safe.json + deploy-sa-live.ts
// SESSION_KEY has NO real default — 1Shot signup pending (ROADMAP 2a); the
// 0x…dead placeholder is unredeemable by construction, so signing it is inert.
const DEFAULT_SAFE = "0xC3E9EF0fE9C7FEfb20e8847eB280f5457Fa3aaE2";
const DEFAULT_SMART_ACCOUNT = "0x12f66323B50F10f51b1D69E1B9FcF1E6668d109A";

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
    const vault = addr("VAULT_ADDRESS", "0xa5A9E6D38Ff4b20e99f80039eD637EE1CC521cd2");
    const days = expiryDays();

    const delegation = createKeeperDelegation({
        from: smartAccount.value,
        to: sessionKey.value,
        vaultAddress: vault.value,
        expirySeconds: days * 24 * 60 * 60,
        chainId: BASE_CHAIN_ID,
    });

    const safeJson = encodeForSafeTransactionBuilder({
        delegation,
        safeAddress: safe.value,
        chainId: BASE_CHAIN_ID,
        name: "cache. keeper ERC-7715 grant",
        description: `Grant session key ${sessionKey.value} permission to call ONLY vault.harvest(uint256) on ${vault.value} for ${days} days.`,
    });

    const here = dirname(fileURLToPath(import.meta.url));
    const outDir = join(here, "out");
    mkdirSync(outDir, {recursive: true});
    const outPath = join(outDir, "keeper-permission-grant.safe.json");
    writeFileSync(outPath, JSON.stringify(safeJson, null, 2) + "\n");

    console.log("─".repeat(72));
    console.log("  cache. KEEPER permission grant — Safe Transaction Builder JSON");
    console.log("─".repeat(72));
    console.log(`  granter Safe        : ${safe.value}${safe.isPlaceholder ? "  ⚠ default (deployed)" : ""}`);
    console.log(`  Smart Account       : ${smartAccount.value}${smartAccount.isPlaceholder ? "  ⚠ default (deployed)" : ""}`);
    console.log(`  session key (1Shot) : ${sessionKey.value}${sessionKey.isPlaceholder ? "  ⚠ PLACEHOLDER — set SESSION_KEY_ADDRESS to the 1Shot relayer EOA and regenerate before signing" : ""}`);
    console.log(`  target vault        : ${vault.value}${vault.isPlaceholder ? "  ⚠ default" : ""}`);
    console.log(`  allowed method      : harvest(uint256)`);
    console.log(`  expiry              : ${days} days`);
    console.log(`  caveats             : ${delegation.caveats.length} (target + method + value≤0 + timestamp)`);
    console.log(`  DelegationManager   : ${safeJson.transactions[0].to}`);
    console.log("");
    console.log(`  → wrote ${outPath}`);
    console.log("  Import this into Safe{Wallet} → Apps → Transaction Builder, review, sign.");
    console.log("─".repeat(72));
}

main();
