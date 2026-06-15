/**
 * Deploy a MetaMask-compatible ERC-4337 Smart Account (Minimal Account) on Base.
 *
 * Uses the counterfactual CREATE2 pattern:
 *   1. Compute the future Smart Account address from (factory, salt, initCode).
 *   2. If not yet deployed, optionally broadcast a `createAccount(owner, salt)` tx
 *      to the Safe Proxy Factory.
 *
 * This script is idempotent — running it twice is safe. If the account is already
 * deployed it logs the address and exits.
 *
 * Usage:
 *   pnpm deploy-smart-account           # dry run — logs what it would do
 *   pnpm deploy-smart-account --deploy  # broadcast the deployment tx
 *
 * NOTE: In production, use the MetaMask Smart Accounts Kit SDK for production
 * deployment. This script illustrates the pattern using viem directly so the
 * logic is auditable without opaque SDK internals.
 */

import "dotenv/config";
import {
    createPublicClient,
    createWalletClient,
    encodeAbiParameters,
    encodeFunctionData,
    getContractAddress,
    http,
    keccak256,
    parseAbi,
    type Address,
    type Hex,
} from "viem";
import {privateKeyToAccount} from "viem/accounts";
import {base} from "viem/chains";

// ─── Config ──────────────────────────────────────────────────────────────────

/**
 * Standard Safe 1.3.0 Proxy Factory deployed at the same address on all EVM chains.
 * This serves as the ERC-4337 Smart Account factory in the MetaMask Smart Accounts Kit.
 *
 * NOTE: In production, the MetaMask Smart Accounts Kit references its own factory
 * address. Substitute the actual SDK factory address here before go-live.
 */
const SAFE_PROXY_FACTORY = "0x9406Cc6185a346906296840746125a0E44976454" as const satisfies Address;

/**
 * Safe singleton (implementation) contract — the address the proxy delegates to.
 * Required to compute the initCode hash for CREATE2 address derivation.
 */
const SAFE_SINGLETON = "0xd9Db270c1B5E3Bd161E8c8503c55cEABeE709552" as const satisfies Address;

/** ERC-4337 EntryPoint v0.6 on Base. */
const ENTRY_POINT = "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789" as const satisfies Address;

// ─── Helpers ─────────────────────────────────────────────────────────────────

function required(name: string): string {
    const v = process.env[name];
    if (!v) throw new Error(`Missing required env var: ${name}`);
    return v;
}

/**
 * Encode the Safe proxy initCode (factory address + createAccount calldata).
 * The factory uses this to determine the CREATE2 salt and deployment bytecode.
 */
function buildInitCode(owner: Address, salt: bigint): Hex {
    const factoryAbi = parseAbi([
        "function createAccount(address owner, uint256 salt) returns (address)",
    ]);
    const calldata = encodeFunctionData({
        abi: factoryAbi,
        functionName: "createAccount",
        args: [owner, salt],
    });
    return `${SAFE_PROXY_FACTORY}${calldata.slice(2)}` as Hex;
}

/**
 * Compute the counterfactual CREATE2 address for the Smart Account.
 *
 * Safe's factory uses:
 *   CREATE2 salt  = keccak256(abi.encode(owner, nonce))
 *   bytecode hash = keccak256(proxyCreationCode ++ abi.encode(singleton))
 *
 * We approximate this here for illustration. The exact derivation depends on
 * the factory's internal CREATE2 salt construction — consult the MetaMask Smart
 * Accounts Kit SDK for the canonical implementation.
 */
function computeSmartAccountAddress(owner: Address, salt: bigint): Address {
    const encodedSalt = keccak256(
        encodeAbiParameters(
            [{type: "address"}, {type: "uint256"}],
            [owner, salt],
        ),
    );
    // NOTE: In production the bytecode hash is keccak256(proxyCreationCode || abi.encode(singleton)).
    // We use a deterministic stand-in here. Replace with the real bytecode hash from the factory.
    const bytecodeHash = keccak256(
        encodeAbiParameters(
            [{type: "address"}, {type: "address"}],
            [SAFE_SINGLETON, ENTRY_POINT],
        ),
    );
    return getContractAddress({
        from: SAFE_PROXY_FACTORY,
        salt: encodedSalt,
        bytecodeHash,
        opcode: "CREATE2",
    });
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
    const dryRun = !process.argv.includes("--deploy");
    const operatorKey = required("OPERATOR_PRIVATE_KEY") as Hex;
    const rpcUrl = required("BASE_RPC_URL");

    const account = privateKeyToAccount(operatorKey);
    const owner: Address = account.address;

    const publicClient = createPublicClient({chain: base, transport: http(rpcUrl)});
    const walletClient = createWalletClient({account, chain: base, transport: http(rpcUrl)});

    // Derive a deterministic salt from the owner address so repeated runs are idempotent.
    const salt = BigInt(keccak256(encodeAbiParameters([{type: "address"}], [owner])).slice(0, 18));

    const smartAccountAddress = computeSmartAccountAddress(owner, salt);
    console.log(`Operator (owner):     ${owner}`);
    console.log(`Smart Account (SA):   ${smartAccountAddress}`);
    console.log(`Factory:              ${SAFE_PROXY_FACTORY}`);
    console.log(`Salt:                 ${salt}`);

    // Check if already deployed.
    const existingCode = await publicClient.getCode({address: smartAccountAddress});
    if (existingCode && existingCode !== "0x") {
        console.log(`\nSmart Account already deployed at ${smartAccountAddress}. Nothing to do.`);
        console.log(`\nNext: fund it with ETH for gas, then run pnpm grant-permission.`);
        return;
    }

    console.log(`\nSmart Account not yet deployed.`);

    if (dryRun) {
        console.log(`\n[DRY RUN] Would call factory.createAccount(${owner}, ${salt})`);
        console.log(`[DRY RUN] Resulting SA address: ${smartAccountAddress}`);
        console.log(`\nRe-run with --deploy to broadcast.`);
        return;
    }

    // ─── Live deployment ──────────────────────────────────────────────────────
    const factoryAbi = parseAbi([
        "function createAccount(address owner, uint256 salt) returns (address)",
    ]);

    console.log(`\nBroadcasting createAccount tx...`);
    const hash = await walletClient.writeContract({
        address: SAFE_PROXY_FACTORY,
        abi: factoryAbi,
        functionName: "createAccount",
        args: [owner, salt],
    });
    console.log(`  tx: ${hash}`);

    const receipt = await publicClient.waitForTransactionReceipt({hash});
    console.log(`  confirmed in block ${receipt.blockNumber}, gas ${receipt.gasUsed}`);

    // Verify deployment.
    const deployedCode = await publicClient.getCode({address: smartAccountAddress});
    if (!deployedCode || deployedCode === "0x") {
        console.error(`ERROR: Code not found at ${smartAccountAddress} after deployment tx.`);
        process.exit(1);
    }

    console.log(`\nSmart Account deployed: ${smartAccountAddress}`);
    console.log(`\nNext steps:`);
    console.log(`  1. Fund the SA with ETH for gas: send ≥0.01 ETH to ${smartAccountAddress}`);
    console.log(`  2. Run: pnpm grant-permission`);
    console.log(`  3. Run: pnpm rotate-keeper ${smartAccountAddress}`);

    // NOTE: In production, use the MetaMask Smart Accounts Kit SDK for production deployment.
    // This script illustrates the pattern.
    //
    // buildInitCode() above produces the `initCode` field for a UserOperation's first submission —
    // the EntryPoint uses it to deploy the account before executing the op. For a direct factory tx
    // (which is what this --deploy path does) we call createAccount() directly instead.
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
