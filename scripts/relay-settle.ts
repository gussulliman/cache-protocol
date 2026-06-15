/**
 * relay-settle.ts — settle an AntSeed payment channel via the PUBLIC 1Shot relayer.
 *
 * The seller-operator role lives in the same already-deployed MetaMask Smart
 * Account behind a scoped ERC-7710 delegation over CacheSellerDelegation's four
 * lifecycle functions. When an AntSeed buyer completes a request, their node hands
 * us a signed SpendingAuth voucher; we redeem it by calling
 * `cacheSellerDelegation.settle(channelId, cumulativeAmount, metadata, buyerSig)`
 * through 1Shot.
 *
 * Like the relayed harvest, the PUBLIC relayer is paid IN-BAND: the batch is TWO
 * executions run as the Smart Account — `USDC.transfer(feeCollector, fee)` then
 * `settle(...)` — and a SINGLE combined seller+fee delegation
 * (createSellerFeeDelegation) authorizes both. The fee comes from the SA's own
 * USDC, never the vault. Fee sizing + signing reuse relay-harvest's helpers.
 *
 * SPRINT 2 SCOPE: a DRY-RUN-able, manually-invoked script — NOT yet wired to a
 * webhook listener (that lands when the AntSeed node integration ships). Use
 * RELAY_ESTIMATE_ONLY=1 to stop after the estimate (submits nothing — the safe
 * test path). Set ONESHOT_DISABLE=1 to skip relaying entirely (build-only).
 *
 * Inputs (CLI flags or env):
 *   --channel-id   / SETTLE_CHANNEL_ID         bytes32 channel id
 *   --amount       / SETTLE_CUMULATIVE_AMOUNT  uint128 cumulative USDC (atoms)
 *   --metadata     / SETTLE_METADATA           bytes   (hex; default 0x)
 *   --buyer-sig    / SETTLE_BUYER_SIG          bytes   buyer's SpendingAuth sig
 *   CACHE_SELLER_DELEGATION_ADDRESS            target contract
 *   OPERATOR_PRIVATE_KEY                       signs the combined delegation (read-only)
 *
 * Run (dry):  railway run -- env RELAY_ESTIMATE_ONLY=1 npm run relay-settle -- --channel-id 0x.. --amount 1000000 --buyer-sig 0x..
 * Run (send): railway run npm run relay-settle -- --channel-id 0x.. --amount 1000000 --buyer-sig 0x..
 */

import {fileURLToPath} from "node:url";
import {createRequire} from "node:module";
import {
    oneshotConfigured,
    submitUserOperation,
    getGasInUsdcEstimate,
    formatUsdc,
    USDC_BASE,
    BASE_CHAIN_ID,
    type UserOperationRequest,
    type RelayExecution,
    type Hex,
} from "./lib/oneshot.js";
import {sizeFeeAmount, encodeTransferCalldata} from "./relay-harvest.js";

export type SettleArgs = {
    channelId: Hex;
    cumulativeAmount: bigint;
    metadata: Hex;
    buyerSig: Hex;
};

// ── Deployed defaults (Base mainnet, 2026-06) — lockstep with sign-permission.ts.
const DEFAULT_SMART_ACCOUNT = "0x12f66323B50F10f51b1D69E1B9FcF1E6668d109A";
const DEFAULT_SESSION_KEY = "0x26a529124f0bbf9af9d8f9f84a43efe47cf1199a";
const DEFAULT_SELLER_DELEGATION = "0x1da1b8cA738635bB489b04A7395ec9859Ea6D31B";
const DEFAULT_FEE_COLLECTOR = "0xE936e8FAf4A5655469182A49a505055B71C17604";

function addrEnv(name: string, fallback: string): Hex {
    const v = process.env[name];
    return (v && /^0x[0-9a-fA-F]{40}$/.test(v) ? v : fallback) as Hex;
}

function smartAccountAddress(): Hex {
    return addrEnv("SMART_ACCOUNT_ADDRESS", DEFAULT_SMART_ACCOUNT);
}
function sessionKeyAddress(): Hex {
    return addrEnv("SESSION_KEY_ADDRESS", DEFAULT_SESSION_KEY);
}
function feeCollectorAddress(): Hex {
    return addrEnv("ONESHOT_FEE_COLLECTOR", DEFAULT_FEE_COLLECTOR);
}

/** Parse `--flag value` pairs from argv into a record. */
function parseFlags(argv: string[]): Record<string, string> {
    const out: Record<string, string> = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a.startsWith("--")) {
            const key = a.slice(2);
            const val = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : "true";
            out[key] = val;
        }
    }
    return out;
}

function requireHex(label: string, value: string | undefined, allowEmpty = false): Hex {
    if ((!value || value.length === 0) && allowEmpty) return "0x" as Hex;
    if (!value || !/^0x[0-9a-fA-F]*$/.test(value)) {
        throw new Error(`${label} must be a 0x-prefixed hex string, got: ${value ?? "(unset)"}`);
    }
    return value as Hex;
}

/** Resolve settle inputs from CLI flags, falling back to env. */
export function resolveSettleArgs(argv: string[] = process.argv.slice(2)): SettleArgs {
    const f = parseFlags(argv);
    const channelId = requireHex("channelId", f["channel-id"] ?? process.env.SETTLE_CHANNEL_ID);
    if (channelId.length !== 66) throw new Error(`channelId must be 32 bytes (66 hex chars), got ${channelId.length}`);
    const amountRaw = f["amount"] ?? process.env.SETTLE_CUMULATIVE_AMOUNT;
    if (!amountRaw || !/^\d+$/.test(amountRaw)) throw new Error(`amount must be a uint128 of USDC atoms, got: ${amountRaw ?? "(unset)"}`);
    return {
        channelId,
        cumulativeAmount: BigInt(amountRaw),
        metadata: requireHex("metadata", f["metadata"] ?? process.env.SETTLE_METADATA ?? "0x", true),
        buyerSig: requireHex("buyerSig", f["buyer-sig"] ?? process.env.SETTLE_BUYER_SIG),
    };
}

function sellerAddress(): Hex {
    return addrEnv("CACHE_SELLER_DELEGATION_ADDRESS", DEFAULT_SELLER_DELEGATION);
}

/**
 * ABI-encode `settle(bytes32 channelId, uint128 cumulativeAmount, bytes metadata,
 * bytes buyerSig)` — signature matches CacheSellerDelegation / antseed.ts exactly.
 */
export function encodeSettleCalldata(a: SettleArgs): Hex {
    const {encodeFunctionData} = createRequire(import.meta.url)("viem") as typeof import("viem");
    return encodeFunctionData({
        abi: [
            {
                type: "function",
                name: "settle",
                stateMutability: "nonpayable",
                inputs: [
                    {name: "channelId", type: "bytes32"},
                    {name: "cumulativeAmount", type: "uint128"},
                    {name: "metadata", type: "bytes"},
                    {name: "buyerSig", type: "bytes"},
                ],
                outputs: [],
            },
        ],
        functionName: "settle",
        args: [a.channelId, a.cumulativeAmount, a.metadata, a.buyerSig],
    }) as Hex;
}

/** The settle execution (the seller action). */
export function settleExecution(a: SettleArgs): RelayExecution {
    return {target: sellerAddress(), value: "0", data: encodeSettleCalldata(a)};
}

/** The USDC fee transfer execution that pays the public relayer. */
export function feeExecution(feeAmount: bigint): RelayExecution {
    return {target: USDC_BASE as Hex, value: "0", data: encodeTransferCalldata(feeCollectorAddress(), feeAmount)};
}

/**
 * Build the relayed settle user op: a single transaction with the signed combined
 * seller+fee delegation (permissionContext) and executions [feeTransfer, settle].
 */
export function buildSettleUserOp(a: SettleArgs, feeAmount: bigint, permissionContext: unknown[]): UserOperationRequest {
    return {
        chainId: String(BASE_CHAIN_ID),
        transactions: [
            {
                permissionContext,
                executions: [feeExecution(feeAmount), settleExecution(a)],
            },
        ],
        memo: `cache. seller settle ${a.channelId} (relayed, fee in USDC)`,
    };
}

function expirySeconds(): number {
    const raw = process.env.EXPIRY_DAYS;
    const days = raw && Number.isFinite(Number(raw)) && Number(raw) > 0 ? Math.min(Number(raw), 30) : 30;
    return days * 24 * 60 * 60;
}

/**
 * Build + sign the combined seller+fee delegation as the Smart Account, using the
 * operator key from env. Returns the SIGNED delegation serialized for the relayer
 * wire. The key is only read, never printed; NO transaction is sent (signature
 * only). viem + the kit imported lazily.
 */
async function buildSignedPermissionContext(): Promise<unknown[]> {
    const {createSellerFeeDelegation, getSmartAccountEnvironment, toRelayerJson} = await import("./lib/smart-account.js");
    const {createPublicClient, http} = await import("viem");
    const {privateKeyToAccount} = await import("viem/accounts");
    const {base} = await import("viem/chains");
    const {toMetaMaskSmartAccount, Implementation} = await import("@metamask/smart-accounts-kit");

    const rawKey = process.env.OPERATOR_PRIVATE_KEY;
    if (!rawKey) {
        throw new Error(
            "OPERATOR_PRIVATE_KEY is required to sign the relayed-settle delegation. " +
                "Run via `railway run npm run relay-settle` where the key lives. " +
                "(The key is only read, never printed, and no transaction is sent here.)",
        );
    }
    const privateKey = (rawKey.startsWith("0x") ? rawKey : `0x${rawKey}`) as Hex;
    if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey)) {
        throw new Error("OPERATOR_PRIVATE_KEY must be a 32-byte hex private key (0x + 64 hex chars).");
    }

    const smartAccount = smartAccountAddress();
    const rpcUrl = process.env.BASE_RPC_URL || "https://mainnet.base.org";

    const delegation = createSellerFeeDelegation({
        from: smartAccount,
        to: sessionKeyAddress(),
        cacheSellerDelegationAddress: sellerAddress(),
        usdcAddress: USDC_BASE,
        expirySeconds: expirySeconds(),
        chainId: BASE_CHAIN_ID,
    });

    const account = privateKeyToAccount(privateKey);
    const client = createPublicClient({chain: base, transport: http(rpcUrl)});
    const sa = await toMetaMaskSmartAccount({
        client,
        implementation: Implementation.Hybrid,
        address: smartAccount,
        signer: {account},
        environment: getSmartAccountEnvironment(BASE_CHAIN_ID),
    });
    const signature = (await sa.signDelegation({delegation, chainId: BASE_CHAIN_ID})) as Hex;
    return [toRelayerJson({...delegation, signature})];
}

async function main(): Promise<void> {
    const args = resolveSettleArgs();
    const estimateOnly = process.env.RELAY_ESTIMATE_ONLY === "1";
    console.log("─".repeat(72));
    console.log(`  cache. AntSeed channel settle via PUBLIC 1Shot relayer${estimateOnly ? "  [ESTIMATE-ONLY / DRY-RUN]" : ""}`);
    console.log("─".repeat(72));
    console.log(`  seller target    : ${sellerAddress()}`);
    console.log(`  channelId        : ${args.channelId}`);
    console.log(`  cumulativeAmount : ${args.cumulativeAmount} USDC atoms`);
    console.log(`  metadata         : ${args.metadata}`);
    console.log(`  buyerSig         : ${args.buyerSig.slice(0, 18)}…`);

    if (!oneshotConfigured()) {
        console.log("\n→ 1Shot disabled (ONESHOT_DISABLE=1).");
        console.log("  DRY-RUN: built the settle calldata but NOT relaying.");
        console.log(`  calldata: ${encodeSettleCalldata(args).slice(0, 18)}…`);
        return;
    }

    console.log(`  Smart Account    : ${smartAccountAddress()}`);
    console.log(`  session key      : ${sessionKeyAddress()}`);
    console.log(`  fee collector    : ${feeCollectorAddress()}`);
    const permissionContext = await buildSignedPermissionContext();

    // Estimate with a placeholder fee (gas is independent of the transferred amount).
    const estimateOp = buildSettleUserOp(args, 1n, permissionContext);
    const estimate = await getGasInUsdcEstimate(estimateOp, BASE_CHAIN_ID);
    console.log(
        `  estimate         : success=${estimate.success} requiredPaymentAmount=${estimate.usdcAtoms} atoms ($${estimate.usdc} USDC)`,
    );
    if (!estimate.success) {
        throw new Error(`relayer estimate failed (success=false): ${JSON.stringify(estimate.raw).slice(0, 300)}`);
    }

    const feeAmount = sizeFeeAmount(estimate.usdcAtoms);
    console.log(`  fee to pay       : ${feeAmount} atoms ($${formatUsdc(feeAmount)} USDC)  [required + buffer, capped]`);

    if (estimateOnly) {
        console.log("\n  RELAY_ESTIMATE_ONLY=1 — stopping after the estimate. NOTHING submitted.");
        console.log("─".repeat(72));
        return;
    }

    const userOp = buildSettleUserOp(args, feeAmount, permissionContext);
    if (estimate.context !== undefined) userOp.context = estimate.context;

    const {operationId, txHash} = await submitUserOperation({userOp, chainId: BASE_CHAIN_ID});
    console.log(`\n  ✓ submitted to 1Shot — operationId=${operationId}${txHash ? ` txHash=${txHash}` : ""}`);
    console.log("  Poll status via relayer_getStatus.");
    console.log("─".repeat(72));
}

const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (invokedDirectly) {
    main().catch((e) => {
        console.error(e instanceof Error ? e.message : e);
        process.exit(1);
    });
}
