/**
 * Trustless harvest relay — runs on Railway cron every 30 minutes.
 *
 * Flow:
 *   1. Read vault.totalAssets() and vault USDC balance via publicClient.
 *   2. Skip if USDC balance < $1 (not worth the gas).
 *   3. Query Aerodrome SlipStream quoter for an informational amountOut log.
 *   4. Construct an ERC-4337 UserOperation targeting vault.harvest(amountIn).
 *      (The vault computes its own slippage floor on-chain from the quoter.)
 *   5. Submit the UserOperation to the 1Shot relay (NOT YET WIRED — see submitToOneShot).
 *   6. Log the resulting tx hash.
 *
 * This script holds NO private key after keeper rotation — it relies on the
 * ERC-7715 permission grant stored in the Smart Account to authorise the call.
 * Only ONE_SHOT_API_KEY is required at runtime.
 *
 * Run:  pnpm relay-harvest
 */

import "dotenv/config";
import {
    createPublicClient,
    erc20Abi,
    formatUnits,
    http,
    parseAbi,
    toHex,
    type Address,
    type Hex,
} from "viem";
import {base} from "viem/chains";

// ─── Constants ────────────────────────────────────────────────────────────────

/** Aerodrome SlipStream Quoter on Base — same address as in harvest.ts */
const SLIPSTREAM_QUOTER = "0x254cF9E1E6e233aa1AC962CB9B05b2cfeAaE15b0" as const satisfies Address;

/** USDC on Base */
const USDC_ADDRESS = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as const satisfies Address;

/** DIEM token on Base */
const DIEM_ADDRESS = "0xF4d97F2da56e8c3098f3a8D538DB630A2606a024" as const satisfies Address;

/** tickSpacing of the USDC/DIEM SlipStream pool */
const POOL_TICK_SPACING = 100;

/** ERC-4337 EntryPoint v0.6 on Base */
const ENTRY_POINT = "0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789" as const satisfies Address;

// TODO: 1Shot API endpoint TBC — verify in 1Shot SDK docs before wiring

/** Minimum USDC in vault to justify a harvest ($1 = 1_000_000 with 6 decimals) */
const HARVEST_MIN_USDC = 1_000_000n;

/** Slippage tolerance: 1% (informational quote only; vault enforces its own floor) */
const SLIPPAGE_BPS = 100n;

// ─── ABIs ─────────────────────────────────────────────────────────────────────

const vaultAbi = parseAbi([
    "function harvest(uint256 amountIn) external returns (uint256)",
    "function totalAssets() external view returns (uint256)",
    "function asset() external view returns (address)",
]);

const quoterAbi = parseAbi([
    "struct QuoteExactInputSingleParams { address tokenIn; address tokenOut; uint256 amountIn; int24 tickSpacing; uint160 sqrtPriceLimitX96; }",
    "function quoteExactInputSingle(QuoteExactInputSingleParams params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)",
]);

// ─── ERC-4337 types ───────────────────────────────────────────────────────────

interface UserOperation {
    sender: Address;
    nonce: Hex;
    initCode: Hex;
    callData: Hex;
    callGasLimit: Hex;
    verificationGasLimit: Hex;
    preVerificationGas: Hex;
    maxFeePerGas: Hex;
    maxPriorityFeePerGas: Hex;
    paymasterAndData: Hex;
    signature: Hex;
}

interface OneShotRequest {
    userOp: UserOperation;
    chainId: number;
    entryPoint: Address;
    permissionId: string;
    apiKey: string;
}

interface OneShotResponse {
    txHash: Hex;
    userOpHash: Hex;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function required(name: string): string {
    const v = process.env[name];
    if (!v) throw new Error(`Missing required env var: ${name}`);
    return v;
}

function optional(name: string): string | undefined {
    const v = process.env[name];
    return v && v.length > 0 ? v : undefined;
}

async function getAmountOutMin(usdcIn: bigint, publicClient: ReturnType<typeof createPublicClient<ReturnType<typeof http>, typeof base>>): Promise<bigint> {
    const {result} = await publicClient.simulateContract({
        address: SLIPSTREAM_QUOTER,
        abi: quoterAbi,
        functionName: "quoteExactInputSingle",
        args: [
            {
                tokenIn: USDC_ADDRESS,
                tokenOut: DIEM_ADDRESS,
                amountIn: usdcIn,
                tickSpacing: POOL_TICK_SPACING,
                sqrtPriceLimitX96: 0n,
            },
        ],
    });
    const amountOut = result[0];
    // Apply 1% slippage floor
    return (amountOut * (10_000n - SLIPPAGE_BPS)) / 10_000n;
}

/**
 * Encode vault.harvest(uint256 amountIn) calldata.
 *
 * Uses manual ABI encoding to avoid an extra import cycle.
 * selector: 0xddc63262 = keccak256("harvest(uint256)")[0:4]
 * The single uint256 argument is zero-padded to 32 bytes (64 hex chars).
 */
function encodeHarvestCalldata(amountIn: bigint): Hex {
    const selector: Hex = "0xddc63262";
    const encoded: Hex = `${selector}${amountIn.toString(16).padStart(64, "0")}` as Hex;
    return encoded;
}

/** Thrown by stubbed integrations that are not yet wired against a real SDK. */
class NotImplementedError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "NotImplementedError";
    }
}

/**
 * Submit the UserOperation to 1Shot's relay endpoint.
 *
 * NOT YET WIRED. The previous implementation POSTed to a fabricated endpoint
 * ("https://1shot.io/api/v1/execute") with an invented request shape. Both the
 * URL and the request/response fields were guesses, so this is intentionally a
 * hard stub until the real integration is confirmed.
 *
 * TODO: 1Shot API endpoint TBC — verify in 1Shot SDK docs before wiring.
 *       Angus to confirm the real endpoint and SDK shape before go-live.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
async function submitToOneShot(request: OneShotRequest): Promise<OneShotResponse> {
    throw new NotImplementedError(
        "submitToOneShot is not wired: the 1Shot relay endpoint and SDK request " +
            "shape are unconfirmed. Awaiting Angus's confirmation of the real endpoint.",
    );
}

/** Post a Discord webhook notification if DISCORD_WEBHOOK_URL is set. */
async function notify(message: string): Promise<void> {
    const webhookUrl = optional("DISCORD_WEBHOOK_URL");
    if (!webhookUrl) return;
    try {
        await fetch(webhookUrl, {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({content: message}),
        });
    } catch (e) {
        // Notifications are best-effort — don't abort the harvest
        console.warn(`Discord notify failed: ${(e as Error).message}`);
    }
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
    const rpcUrl = required("BASE_RPC_URL");
    const vaultAddress = required("VAULT_ADDRESS") as Address;
    const oneShotApiKey = required("ONE_SHOT_API_KEY");
    const smartAccountAddress = required("SMART_ACCOUNT_ADDRESS") as Address;
    const permissionId = required("ONE_SHOT_PERMISSION_ID");

    const publicClient = createPublicClient({chain: base, transport: http(rpcUrl)});

    // ─── Step 1: Check vault state ────────────────────────────────────────────
    const [totalAssets, assetAddress] = await Promise.all([
        publicClient.readContract({address: vaultAddress, abi: vaultAbi, functionName: "totalAssets"}),
        publicClient.readContract({address: vaultAddress, abi: vaultAbi, functionName: "asset"}),
    ]);

    const usdcBalance = await publicClient.readContract({
        address: assetAddress as Address,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [vaultAddress],
    });

    console.log(`Vault USDC balance : $${formatUnits(usdcBalance, 6)}`);
    console.log(`Vault totalAssets  : ${formatUnits(totalAssets, 18)} DIEM`);

    // ─── Step 2: Skip if below threshold ─────────────────────────────────────
    if (usdcBalance < HARVEST_MIN_USDC) {
        console.log(`Below $1 threshold. Skipping harvest.`);
        return;
    }

    // ─── Step 3: Informational quote via Aerodrome ────────────────────────────
    // The vault.harvest(amountIn) call computes its own on-chain slippage floor;
    // this quote is logged for operator visibility only and is NOT passed as an arg.
    const amountOutMin = await getAmountOutMin(usdcBalance, publicClient);
    if (amountOutMin === 0n) {
        console.error(`SlipStream quote returned 0 DIEM — pool may be empty. Aborting.`);
        process.exit(2);
    }
    console.log(`expected DIEM out (1% slippage): ${formatUnits(amountOutMin, 18)} DIEM`);

    // ─── Step 4: Construct UserOperation ─────────────────────────────────────
    // harvest(uint256 amountIn) — swap the vault's full available USDC balance.
    const callData = encodeHarvestCalldata(usdcBalance);

    // Fetch current nonce from EntryPoint
    const entryPointAbi = parseAbi([
        "function getNonce(address sender, uint192 key) external view returns (uint256 nonce)",
    ]);
    const nonce = await publicClient.readContract({
        address: ENTRY_POINT,
        abi: entryPointAbi,
        functionName: "getNonce",
        args: [smartAccountAddress, 0n],
    });

    // Fetch current gas fees
    const feeData = await publicClient.estimateFeesPerGas();

    const userOp: UserOperation = {
        sender: smartAccountAddress,
        nonce: toHex(nonce),
        initCode: "0x",           // already deployed
        callData,
        callGasLimit: toHex(200_000n),
        verificationGasLimit: toHex(100_000n),
        preVerificationGas: toHex(50_000n),
        maxFeePerGas: toHex(feeData.maxFeePerGas ?? 1_000_000n),
        maxPriorityFeePerGas: toHex(feeData.maxPriorityFeePerGas ?? 100_000n),
        paymasterAndData: "0x",   // SA pays gas from its own ETH balance
        // Signature is validated by the ERC-7715 delegation framework on-chain,
        // not by a traditional ECDSA check here. 1Shot injects the permission proof.
        signature: "0x",
    };

    console.log(`\nUserOperation constructed:`);
    console.log(`  sender  : ${userOp.sender}`);
    console.log(`  nonce   : ${userOp.nonce}`);
    console.log(`  callData: ${userOp.callData.slice(0, 66)}...`);

    // ─── Step 5: Submit to 1Shot ──────────────────────────────────────────────
    console.log(`\nSubmitting to 1Shot relay...`);

    // TODO: wire real 1Shot API key
    const result = await submitToOneShot({
        userOp,
        chainId: base.id,
        entryPoint: ENTRY_POINT,
        permissionId,
        apiKey: oneShotApiKey,
    });

    // ─── Step 6: Log result ───────────────────────────────────────────────────
    console.log(`\nHarvest relayed successfully.`);
    console.log(`  txHash    : ${result.txHash}`);
    console.log(`  userOpHash: ${result.userOpHash}`);

    await notify(
        `cache. harvest relayed | vault=${vaultAddress} | usdc=$${formatUnits(usdcBalance, 6)} | tx=${result.txHash}`,
    );
}

main().catch(async (e) => {
    const message = `cache. harvest relay FAILED: ${(e as Error).message}`;
    console.error(message);
    await fetch(process.env["DISCORD_WEBHOOK_URL"] ?? "", {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({content: message}),
    }).catch(() => undefined);
    process.exit(1);
});
