/**
 * One-shot LIVE deploy of the keeper Smart Account (MetaMask Hybrid DeleGator).
 *
 * Unlike deploy-keeper-smart-account.ts (the plan printer, dry-run by
 * construction), this script actually broadcasts — but ONLY with
 * CONFIRM_DEPLOY=1. Without it: prints the counterfactual address and the
 * factory call it would send, sends nothing.
 *
 * The account is deployed via the kit's own factory encoding (no hand-rolled
 * initcode), owner = the operator EOA (per LAUNCH_RUNBOOK Part 14 Step 1 —
 * the EOA owner is what signs the ERC-7715 grants; Safe handoff follows the
 * grant signing, revisited in Step 2).
 *
 * Run (dry):   railway run npx tsx deploy-sa-live.ts
 * Run (live):  railway run -- env CONFIRM_DEPLOY=1 npx tsx deploy-sa-live.ts
 */
import {Implementation, toMetaMaskSmartAccount} from "@metamask/smart-accounts-kit";
import {account, publicClient, walletClient} from "./lib/viem.js";

const EXECUTE = process.env.CONFIRM_DEPLOY === "1";

async function main() {
    console.log(`deploy-sa-live @ ${new Date().toISOString()} — ${EXECUTE ? "LIVE BROADCAST" : "DRY-RUN"}`);
    console.log(`  owner (operator EOA): ${account.address}`);

    const sa = await toMetaMaskSmartAccount({
        client: publicClient,
        implementation: Implementation.Hybrid,
        deployParams: [account.address, [], [], []],
        deploySalt: "0x",
        signatory: {account},
    });

    const address = sa.address;
    console.log(`  counterfactual Smart Account: ${address}`);

    const existing = await publicClient.getCode({address});
    if (existing && existing !== "0x") {
        console.log("  ✓ already deployed (code present) — nothing to do");
        return;
    }

    const {factory, factoryData} = await sa.getFactoryArgs();
    if (!factory || !factoryData) throw new Error("kit returned no factory args");
    console.log(`  factory: ${factory}`);
    console.log(`  factoryData: ${factoryData.slice(0, 42)}… (${(factoryData.length - 2) / 2} bytes)`);

    if (!EXECUTE) {
        console.log("\n  DRY-RUN — no tx sent. Re-run with CONFIRM_DEPLOY=1 to deploy.");
        return;
    }

    const hash = await walletClient.sendTransaction({to: factory, data: factoryData});
    console.log(`  deploy tx: ${hash}`);
    const receipt = await publicClient.waitForTransactionReceipt({hash});
    console.log(`  status: ${receipt.status} (block ${receipt.blockNumber}, gas ${receipt.gasUsed})`);

    const code = await publicClient.getCode({address});
    if (!code || code === "0x") throw new Error("post-deploy check failed: no code at counterfactual address");
    console.log(`  ✓ Smart Account live at ${address}`);
    console.log(`\n  SMART_ACCOUNT_ADDRESS=${address}`);
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
