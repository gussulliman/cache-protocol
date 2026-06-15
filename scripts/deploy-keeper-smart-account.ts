// DRY-RUN ONLY. Set CONFIRM_DEPLOY=1 + run with explicit broadcast flag to actually deploy.
// Mini agents NEVER set CONFIRM_DEPLOY.
//
// deploy-keeper-smart-account.ts — what a real keeper Smart Account deploy WOULD do.
//
// This script READS chain config and PRINTS the plan. It never sends a
// transaction. It models deploying a MetaMask Hybrid DeleGator (the default
// counterfactual Smart Account) bound to OPERATOR_ADDRESS as the initial owner,
// then handing ownership to the Safe.
//
// Env (all optional for DRY-RUN — placeholders are substituted and flagged):
//   BASE_RPC_URL                     — Base RPC (read-only; only used if present)
//   VAULT_ADDRESS                    — cache. DIEM vault
//   CACHE_SELLER_DELEGATION_ADDRESS  — AntSeed seller façade (placeholder OK pre-deploy)
//   SAFE_ADDRESS                     — Safe that will OWN + GRANT
//   OPERATOR_ADDRESS                 — Smart Account initial owner (multisig or EOA)
//
// Run:  npm run deploy-keeper-smart-account   (DRY-RUN, prints plan, exits 0)

import {getSmartAccountEnvironment, BASE_CHAIN_ID} from "./lib/smart-account.js";

const PLACEHOLDER = "0x0000000000000000000000000000000000000000";

/** Read an env var or fall back to a clearly-marked placeholder. */
function envOrPlaceholder(name: string): {value: string; isPlaceholder: boolean} {
    const v = process.env[name];
    if (v && /^0x[0-9a-fA-F]{40}$/.test(v)) return {value: v, isPlaceholder: false};
    if (v && name === "BASE_RPC_URL") return {value: v, isPlaceholder: false};
    return {value: PLACEHOLDER, isPlaceholder: true};
}

function line(label: string, {value, isPlaceholder}: {value: string; isPlaceholder: boolean}): string {
    return `  ${label.padEnd(34)} ${value}${isPlaceholder ? "   ⚠ PLACEHOLDER (set in Railway env at deploy time)" : ""}`;
}

async function main() {
    const confirm = process.env.CONFIRM_DEPLOY === "1";

    console.log("─".repeat(78));
    console.log("  cache. keeper Smart Account — DEPLOY PLAN (DRY-RUN)");
    console.log("─".repeat(78));

    if (confirm) {
        // We still refuse to broadcast: this script has no signing/broadcast path
        // by construction. CONFIRM_DEPLOY only changes the banner, never behaviour.
        console.error(
            "\n  CONFIRM_DEPLOY=1 is set, but this script is DRY-RUN ONLY and has no\n" +
                "  broadcast path. Use the documented Foundry/Safe flow to actually deploy.\n",
        );
    }

    const rpc = envOrPlaceholder("BASE_RPC_URL");
    const vault = envOrPlaceholder("VAULT_ADDRESS");
    const seller = envOrPlaceholder("CACHE_SELLER_DELEGATION_ADDRESS");
    const safe = envOrPlaceholder("SAFE_ADDRESS");
    const operator = envOrPlaceholder("OPERATOR_ADDRESS");

    const env = getSmartAccountEnvironment(BASE_CHAIN_ID);

    console.log("\nInputs:");
    console.log(line("BASE_RPC_URL", rpc));
    console.log(line("VAULT_ADDRESS", vault));
    console.log(line("CACHE_SELLER_DELEGATION_ADDRESS", seller));
    console.log(line("SAFE_ADDRESS (owner + granter)", safe));
    console.log(line("OPERATOR_ADDRESS (initial owner)", operator));

    console.log("\nResolved MetaMask Smart Accounts environment (Base mainnet):");
    console.log(`  DelegationManager                  ${env.DelegationManager}`);
    console.log(`  EntryPoint                         ${env.EntryPoint}`);
    console.log(`  HybridDeleGator implementation     ${env.implementations.HybridDeleGatorImpl}`);
    console.log(`  EIP7702Stateless implementation    ${env.implementations.EIP7702StatelessDeleGatorImpl}`);
    console.log(`  TimestampEnforcer                  ${env.caveatEnforcers.TimestampEnforcer}`);
    console.log(`  AllowedTargetsEnforcer             ${env.caveatEnforcers.AllowedTargetsEnforcer}`);
    console.log(`  AllowedMethodsEnforcer             ${env.caveatEnforcers.AllowedMethodsEnforcer}`);

    console.log("\nWhat this WOULD do (no tx sent):");
    console.log("  1. Deploy a MetaMask Hybrid DeleGator Smart Account.");
    console.log(`       implementation: ${env.implementations.HybridDeleGatorImpl}`);
    console.log(`       initial owner (signer): OPERATOR_ADDRESS = ${operator.value}`);
    console.log("       (EOA owner; pass signers=[OPERATOR_ADDRESS], no P256 keys)");
    console.log("     Alternatively, for the EIP-7702 demo path, upgrade OPERATOR_ADDRESS");
    console.log(`     in place to the Stateless DeleGator impl ${env.implementations.EIP7702StatelessDeleGatorImpl}.`);
    console.log("");
    console.log("  2. Constructor / factory args (Hybrid):");
    console.log(`       owner            = ${operator.value}`);
    console.log("       p256KeyIds       = []        (EOA-owned, no passkeys)");
    console.log("       p256XValues      = []");
    console.log("       p256YValues      = []");
    console.log("");
    console.log("  3. Counterfactual address: deterministic from initcode + salt.");
    console.log("     Compute on-chain via the SimpleFactory:");
    console.log(`       SimpleFactory.computeAddress(initcode, salt)  @ ${env.SimpleFactory}`);
    console.log("     (DRY-RUN cannot print the live address without OPERATOR_ADDRESS +");
    console.log("      a salt; do this in the Foundry deploy script at broadcast time.)");
    console.log("");
    console.log("  4. Post-deploy ownership handoff to the Safe:");
    console.log(`       smartAccount.transferOwnership(${safe.value})`);
    console.log("       → Safe becomes sole owner; OPERATOR_ADDRESS loses control.");
    console.log("       → The Safe then signs the two ERC-7715 grants (see");
    console.log("         grant-keeper-permission.ts / grant-seller-permission.ts).");

    console.log("\n" + "─".repeat(78));
    console.log("  DRY-RUN complete. No transaction was sent. Nothing was written.");
    console.log("  To deploy for real: use the Foundry deploy script + Safe UI per");
    console.log("  LAUNCH_RUNBOOK.md Part 14. Mini agents NEVER broadcast.");
    console.log("─".repeat(78));
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
