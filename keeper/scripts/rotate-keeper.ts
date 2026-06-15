/**
 * Generate Safe Transaction Builder JSON to rotate the DiemVault keeper from
 * the current EOA to the new Smart Account address.
 *
 * Usage:
 *   pnpm rotate-keeper <SMART_ACCOUNT_ADDRESS>
 *
 * Output:
 *   1. Raw calldata for vault.setKeeper(smartAccountAddress)
 *   2. A Safe Transaction Builder JSON object — import this at app.safe.global
 *      under "New Transaction → Transaction Builder" to propose the rotation tx.
 *
 * The Safe multisig owners must approve and execute the transaction. Once confirmed,
 * vault.keeper() will return the Smart Account address and the EOA keeper can be
 * decommissioned from Railway.
 *
 * Env vars required:
 *   BASE_RPC_URL   — RPC endpoint (used to verify current keeper before generating tx)
 *   VAULT_ADDRESS  — DiemVault contract address on Base
 */

import "dotenv/config";
import {
    createPublicClient,
    encodeFunctionData,
    http,
    parseAbi,
    type Address,
} from "viem";
import {base} from "viem/chains";

// ─── Safe Transaction Builder schema ─────────────────────────────────────────

interface SafeTransaction {
    to: Address;
    value: string;
    data: string;
}

interface SafeBatchFile {
    version: "1.0";
    chainId: string;
    createdAt: number;
    meta: {
        name: string;
        description: string;
        createdFromSafeAddress: string;
        createdFromOwnerAddress: string;
    };
    transactions: SafeTransaction[];
}

// ─── ABIs ─────────────────────────────────────────────────────────────────────

const vaultAbi = parseAbi([
    "function setKeeper(address newKeeper) external",
    "function keeper() external view returns (address)",
]);

// ─── Helpers ─────────────────────────────────────────────────────────────────

function required(name: string): string {
    const v = process.env[name];
    if (!v) throw new Error(`Missing required env var: ${name}`);
    return v;
}

function isAddress(value: string): value is Address {
    return /^0x[0-9a-fA-F]{40}$/.test(value);
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
    const smartAccountAddress = process.argv[2];

    if (!smartAccountAddress || !isAddress(smartAccountAddress)) {
        console.error(`Usage: pnpm rotate-keeper <SMART_ACCOUNT_ADDRESS>`);
        console.error(`Example: pnpm rotate-keeper 0xAbCd...1234`);
        process.exit(1);
    }

    const rpcUrl = required("BASE_RPC_URL");
    const vaultAddress = required("VAULT_ADDRESS") as Address;

    const publicClient = createPublicClient({chain: base, transport: http(rpcUrl)});

    // ─── Verify current keeper ────────────────────────────────────────────────
    const currentKeeper = await publicClient.readContract({
        address: vaultAddress,
        abi: vaultAbi,
        functionName: "keeper",
    });
    console.log(`Current vault.keeper() : ${currentKeeper}`);
    console.log(`New keeper (Smart Acct): ${smartAccountAddress}`);

    if (currentKeeper.toLowerCase() === smartAccountAddress.toLowerCase()) {
        console.log(`\nKeeper is already set to ${smartAccountAddress}. Nothing to do.`);
        return;
    }

    // ─── Encode setKeeper calldata ────────────────────────────────────────────
    //
    // setKeeper(address) selector: keccak256("setKeeper(address)")[0:4]
    // We use encodeFunctionData from viem which computes this inline.
    const calldata = encodeFunctionData({
        abi: vaultAbi,
        functionName: "setKeeper",
        args: [smartAccountAddress],
    });

    // Extract and log the 4-byte selector for documentation purposes.
    const selector = calldata.slice(0, 10);
    console.log(`\nsetKeeper selector : ${selector}`);
    console.log(`Calldata           : ${calldata}`);

    // ─── Build Safe Transaction Builder JSON ──────────────────────────────────
    //
    // Import this JSON at app.safe.global → New Transaction → Transaction Builder
    // Format follows the Safe Transaction Builder v1.0 schema.
    const safeBatch: SafeBatchFile = {
        version: "1.0",
        chainId: "8453", // Base mainnet
        createdAt: Date.now(),
        meta: {
            name: "Rotate DiemVault Keeper to Smart Account",
            description:
                `Transfers keeper rights on DiemVault (${vaultAddress}) from the current ` +
                `EOA keeper (${currentKeeper}) to the ERC-4337 Smart Account ` +
                `(${smartAccountAddress}). After execution, harvest() can only be called ` +
                `by the Smart Account via the 1Shot relayer using the ERC-7715 permission grant.`,
            createdFromSafeAddress: "",   // fill with your Safe address before importing
            createdFromOwnerAddress: "",  // fill with your connected wallet address
        },
        transactions: [
            {
                to: vaultAddress,
                value: "0",
                data: calldata,
            },
        ],
    };

    // ─── Output ───────────────────────────────────────────────────────────────

    console.log(`\n${"─".repeat(60)}`);
    console.log(`Import the JSON below into Safe Transaction Builder at app.safe.global`);
    console.log(`  1. Go to app.safe.global → select your Safe`);
    console.log(`  2. New Transaction → Transaction Builder`);
    console.log(`  3. Click "Import" and paste or upload the JSON below`);
    console.log(`  4. Simulate, then propose and collect signatures`);
    console.log(`  5. After execution, verify: vault.keeper() == ${smartAccountAddress}`);
    console.log(`${"─".repeat(60)}\n`);

    console.log(JSON.stringify(safeBatch, null, 2));

    console.log(`\n${"─".repeat(60)}`);
    console.log(`Post-rotation checklist:`);
    console.log(`  [ ] vault.keeper() returns ${smartAccountAddress}`);
    console.log(`  [ ] Remove OPERATOR_PRIVATE_KEY from Railway env`);
    console.log(`  [ ] Update Railway service to run relay-harvest.ts`);
    console.log(`  [ ] Confirm next cron tick produces a 1Shot relay tx`);
    console.log(`${"─".repeat(60)}`);
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
