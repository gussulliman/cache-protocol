/**
 * relay-harvest.ts — schedule vault.harvest() via the PUBLIC 1Shot relayer.
 *
 * cache.'s keeper role lives in an already-deployed MetaMask Smart Account
 * (Hybrid DeleGator, 0x12f6…109A) owned by the operator EOA. The public 1Shot
 * relayer redeems a scoped, time-bounded ERC-7710 delegation on the SA's behalf:
 * it bundles the executions, pays the gas, and is paid back in USDC.
 *
 * ── How the relayer is paid (the key design, funded by Gus) ──────────────────
 * The PUBLIC relayer has no managed account to bill. Instead we PAY IT IN-BAND:
 * the relayed batch is TWO executions, run AS the Smart Account —
 *
 *     [ USDC.transfer(feeCollector, feeAmount),   ← pays 1Shot, from the SA's USDC
 *       vault.harvest(amountIn) ]                 ← the actual keeper action
 *
 * feeAmount ≥ the estimate's requiredPaymentAmount (we add a small buffer). The
 * fee comes from the SA's OWN USDC balance (Gus funded the SA with ~$5) — NEVER
 * from the vault. amountIn = the vault's current USDC balance (the swap source).
 *
 * A SINGLE combined delegation (createKeeperFeeDelegation) authorizes BOTH
 * executions: targets {vault, USDC}, selectors {harvest, transfer}, ≤30-day
 * expiry. Blast radius is bounded to the SA's small USDC balance — see the
 * SECURITY block in lib/smart-account.ts. We BUILD AND SIGN that delegation at
 * runtime with the operator key (the cron has OPERATOR_PRIVATE_KEY), so the
 * permission context is always fresh and never stored.
 *
 *   ONESHOT path  (default — public relayer needs no key):
 *       read vault USDC + threshold → build+sign combined delegation → estimate
 *       USDC fee → build fee transfer (required + buffer) → submit
 *       [feeTransfer, harvest] with the price-lock context → log operationId.
 *
 *   DRY-RUN  (RELAY_ESTIMATE_ONLY=1):
 *       stop after the estimate and print requiredPaymentAmount. Submits NOTHING.
 *       This is the SAFE way to test the live wiring (no transaction is sent).
 *
 *   FALLBACK path (ONESHOT_DISABLE=1):
 *       spawn the existing direct-signed harvest.ts unchanged.
 *
 * The harvest's slippage protection is unchanged: enforced ON-CHAIN by the vault
 * (it re-quotes SlipStream and rejects swaps worse than maxHarvestSlippageBps).
 * This script does not re-derive the floor — pinning amountIn to the observed
 * balance is sufficient, exactly as harvest.ts.
 *
 * Run (dry estimate, safe):  railway run -- env RELAY_ESTIMATE_ONLY=1 npm run relay-harvest
 * Run (real send):           railway run npm run relay-harvest
 * Cron:                      driven by cron.ts when ONESHOT_API_KEY is set.
 */

import {dirname, join} from "node:path";
import {fileURLToPath} from "node:url";
import {spawn} from "node:child_process";
import {createRequire} from "node:module";
import {
    oneshotConfigured,
    submitUserOperation,
    getGasInUsdcEstimate,
    USDC_BASE,
    BASE_CHAIN_ID,
    type UserOperationRequest,
    type RelayExecution,
    type Hex,
} from "./lib/oneshot.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Which harvest path will run, given the current env. Pure — unit-tested. */
export function harvestPath(): "oneshot" | "direct" {
    return oneshotConfigured() ? "oneshot" : "direct";
}

// ── Deployed defaults (Base mainnet, 2026-06) — kept in lockstep with
//    lib/smart-account.ts / grant-keeper-permission.ts / sign-permission.ts.
const DEFAULT_VAULT = "0xa5A9E6D38Ff4b20e99f80039eD637EE1CC521cd2";
const DEFAULT_SMART_ACCOUNT = "0x12f66323B50F10f51b1D69E1B9FcF1E6668d109A";
const DEFAULT_SESSION_KEY = "0x26a529124f0bbf9af9d8f9f84a43efe47cf1199a";
/** 1Shot public-relayer fee collector (validated) — the USDC fee transfer target. */
const DEFAULT_FEE_COLLECTOR = "0xE936e8FAf4A5655469182A49a505055B71C17604";

function addrEnv(name: string, fallback: string): Hex {
    const v = process.env[name];
    return (v && /^0x[0-9a-fA-F]{40}$/.test(v) ? v : fallback) as Hex;
}

function vaultAddress(): Hex {
    return addrEnv("VAULT_ADDRESS", DEFAULT_VAULT);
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

// ── Fee sizing ───────────────────────────────────────────────────────────────
// The relayer quotes requiredPaymentAmount (USDC atoms) in the estimate. We pay
// that PLUS a buffer to absorb price drift between estimate and inclusion. The
// buffer is max(20%, RELAY_FEE_BUFFER_ATOMS) and is capped so a bad quote can't
// drain more than RELAY_FEE_MAX_ATOMS of the SA's USDC.

/** Floor buffer in USDC atoms (default 2000 atoms = $0.002). */
function feeBufferAtoms(): bigint {
    const raw = process.env.RELAY_FEE_BUFFER_ATOMS;
    if (raw && /^\d+$/.test(raw)) return BigInt(raw);
    return 2_000n;
}

/** Hard ceiling on the fee we will ever pay (default 1_000_000 atoms = $1.00). */
function feeMaxAtoms(): bigint {
    const raw = process.env.RELAY_FEE_MAX_ATOMS;
    if (raw && /^\d+$/.test(raw)) return BigInt(raw);
    return 1_000_000n;
}

/**
 * Size the fee transfer from the estimate's requiredPaymentAmount: add the larger
 * of +20% or the floor buffer, then cap at feeMaxAtoms. Pure — unit-tested.
 */
export function sizeFeeAmount(requiredPaymentAmount: bigint, bufferAtoms = feeBufferAtoms(), maxAtoms = feeMaxAtoms()): bigint {
    if (requiredPaymentAmount < 0n) throw new Error(`requiredPaymentAmount must be >= 0, got ${requiredPaymentAmount}`);
    const pct = (requiredPaymentAmount * 20n) / 100n; // +20%
    const buffer = pct > bufferAtoms ? pct : bufferAtoms;
    const sized = requiredPaymentAmount + buffer;
    return sized > maxAtoms ? maxAtoms : sized;
}

/**
 * ABI-encode `harvest(uint256 amountIn)` calldata. viem is imported lazily so
 * this module stays import-safe (no chain / no env) for the path-selection test.
 */
export function encodeHarvestCalldata(amountIn: bigint): Hex {
    const {encodeFunctionData} = createRequire(import.meta.url)("viem") as typeof import("viem");
    return encodeFunctionData({
        abi: [
            {
                type: "function",
                name: "harvest",
                stateMutability: "nonpayable",
                inputs: [{name: "amountIn", type: "uint256"}],
                outputs: [{name: "", type: "uint256"}],
            },
        ],
        functionName: "harvest",
        args: [amountIn],
    }) as Hex;
}

/** ABI-encode `transfer(address to, uint256 amount)` — the canonical ERC-20 selector. */
export function encodeTransferCalldata(to: Hex, amount: bigint): Hex {
    const {encodeFunctionData} = createRequire(import.meta.url)("viem") as typeof import("viem");
    return encodeFunctionData({
        abi: [
            {
                type: "function",
                name: "transfer",
                stateMutability: "nonpayable",
                inputs: [
                    {name: "to", type: "address"},
                    {name: "amount", type: "uint256"},
                ],
                outputs: [{name: "", type: "bool"}],
            },
        ],
        functionName: "transfer",
        args: [to, amount],
    }) as Hex;
}

/** The harvest execution (the keeper action). */
export function harvestExecution(amountIn: bigint): RelayExecution {
    return {target: vaultAddress(), value: "0", data: encodeHarvestCalldata(amountIn)};
}

/** The USDC fee transfer execution that pays the public relayer (from the SA's USDC). */
export function feeExecution(feeAmount: bigint): RelayExecution {
    return {target: USDC_BASE as Hex, value: "0", data: encodeTransferCalldata(feeCollectorAddress(), feeAmount)};
}

/**
 * Build the relayed user op: a single transaction carrying the signed combined
 * delegation (`permissionContext`) and the executions `[feeTransfer, harvest]`.
 * The signed delegation must already be run through toRelayerJson by the caller.
 *
 * The fee transfer is listed FIRST so the relayer is paid before the harvest runs
 * (both succeed-or-revert together as one bundle, so ordering is for clarity).
 */
export function buildHarvestUserOp(
    amountIn: bigint,
    feeAmount: bigint,
    permissionContext: unknown[],
): UserOperationRequest {
    return {
        chainId: String(BASE_CHAIN_ID),
        transactions: [
            {
                permissionContext,
                executions: [feeExecution(feeAmount), harvestExecution(amountIn)],
            },
        ],
        memo: "cache. keeper harvest (relayed, fee in USDC)",
    };
}

/**
 * Build an ESTIMATE-only user op. The relayer estimate needs a fee execution to
 * simulate, but we don't know the fee yet — so we use a placeholder fee
 * (RELAY_ESTIMATE_PLACEHOLDER_FEE atoms, default 100000 = $0.10). It MUST be
 * >= the relayer's per-token minimum fee (10000 atoms / $0.01 for USDC) or the
 * estimate is rejected ("Mock payment must be at least the chain minimum fee").
 * The estimate's gas does not depend on the transferred amount, so this gives a
 * faithful requiredPaymentAmount which we then size the real fee against. The
 * placeholder is estimate-only — the real send uses sizeFeeAmount(requiredPaymentAmount).
 * Pure given inputs.
 */
export function buildEstimateUserOp(amountIn: bigint, permissionContext: unknown[]): UserOperationRequest {
    const placeholder = (() => {
        const raw = process.env.RELAY_ESTIMATE_PLACEHOLDER_FEE;
        return raw && /^\d+$/.test(raw) ? BigInt(raw) : 100_000n;
    })();
    return buildHarvestUserOp(amountIn, placeholder, permissionContext);
}

/** Spawn the existing direct-signed harvest.ts and resolve on exit. */
function runDirectHarvest(): Promise<number> {
    return new Promise((resolve) => {
        console.log("→ 1Shot disabled (ONESHOT_DISABLE=1); falling back to direct-signed harvest.ts");
        const child = spawn("npx", ["tsx", join(__dirname, "harvest.ts")], {stdio: "inherit", env: process.env});
        child.on("exit", (code) => resolve(code ?? 0));
    });
}

/**
 * Build + sign the combined keeper+fee delegation as the Smart Account, using the
 * operator key from env. Returns the SIGNED delegation already serialized for the
 * relayer wire (run through toRelayerJson). Imports viem + the kit lazily so the
 * fallback path and the path-selection test need no env / no chain.
 *
 * SECURITY: OPERATOR_PRIVATE_KEY is only READ, never printed. NO transaction is
 * sent here — this is a local EIP-712 signature only (see sign-permission.ts).
 */
async function buildSignedPermissionContext(opts: {expirySeconds: number}): Promise<unknown[]> {
    const {createKeeperFeeDelegation, getSmartAccountEnvironment, toRelayerJson} = await import("./lib/smart-account.js");
    const {createPublicClient, http} = await import("viem");
    const {privateKeyToAccount} = await import("viem/accounts");
    const {base} = await import("viem/chains");
    const {toMetaMaskSmartAccount, Implementation} = await import("@metamask/smart-accounts-kit");

    const rawKey = process.env.OPERATOR_PRIVATE_KEY;
    if (!rawKey) {
        throw new Error(
            "OPERATOR_PRIVATE_KEY is required to sign the relayed-harvest delegation. " +
                "Run via `railway run npm run relay-harvest` where the key lives. " +
                "(The key is only read, never printed, and no transaction is sent here.)",
        );
    }
    const privateKey = (rawKey.startsWith("0x") ? rawKey : `0x${rawKey}`) as Hex;
    if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey)) {
        throw new Error("OPERATOR_PRIVATE_KEY must be a 32-byte hex private key (0x + 64 hex chars).");
    }

    const smartAccount = smartAccountAddress();
    const rpcUrl = process.env.BASE_RPC_URL || "https://mainnet.base.org";

    const delegation = createKeeperFeeDelegation({
        from: smartAccount,
        to: sessionKeyAddress(),
        vaultAddress: vaultAddress(),
        usdcAddress: USDC_BASE,
        expirySeconds: opts.expirySeconds,
        chainId: BASE_CHAIN_ID,
    });

    const account = privateKeyToAccount(privateKey);
    const client = createPublicClient({chain: base, transport: http(rpcUrl)});
    // address-only construction → no factory/counterfactual lookup, no RPC call.
    const sa = await toMetaMaskSmartAccount({
        client,
        implementation: Implementation.Hybrid,
        address: smartAccount,
        signer: {account},
        environment: getSmartAccountEnvironment(BASE_CHAIN_ID),
    });
    const signature = (await sa.signDelegation({delegation, chainId: BASE_CHAIN_ID})) as Hex;
    const signed = {...delegation, signature};

    // The relayer wants the signed delegation OBJECT (bigints/bytes → 0x-hex),
    // wrapped in the permissionContext ARRAY.
    return [toRelayerJson(signed)];
}

function expirySeconds(): number {
    const raw = process.env.EXPIRY_DAYS;
    const days = raw && Number.isFinite(Number(raw)) && Number(raw) > 0 ? Math.min(Number(raw), 30) : 30;
    return days * 24 * 60 * 60;
}

async function runOneshotHarvest(): Promise<void> {
    // Read the vault's USDC balance + threshold via the existing chain helpers.
    // Imported lazily so the fallback path and the path-selection test need no env.
    const {publicClient, USDC_ADDRESS} = await import("./lib/viem.js");
    const {env} = await import("./lib/env.js");
    const {erc20Abi, formatUnits} = await import("viem");

    const estimateOnly = process.env.RELAY_ESTIMATE_ONLY === "1";
    console.log("─".repeat(72));
    console.log(`  cache. keeper harvest via PUBLIC 1Shot relayer${estimateOnly ? "  [ESTIMATE-ONLY / DRY-RUN]" : ""}`);
    console.log("─".repeat(72));

    const usdcBalance = (await publicClient.readContract({
        address: USDC_ADDRESS,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [env.vaultAddress],
    })) as bigint;
    console.log(`  vault USDC balance : $${formatUnits(usdcBalance, 6)}`);
    if (usdcBalance < env.harvestMinUsdc) {
        console.log(`  below threshold ($${formatUnits(env.harvestMinUsdc, 6)}) — skipping.`);
        return;
    }
    const amountIn = usdcBalance;

    // Build + sign the combined delegation at runtime (fresh, never stored).
    console.log(`  Smart Account      : ${smartAccountAddress()}`);
    console.log(`  session key (1Shot): ${sessionKeyAddress()}`);
    console.log(`  fee collector      : ${feeCollectorAddress()}`);
    const permissionContext = await buildSignedPermissionContext({expirySeconds: expirySeconds()});
    console.log(`  permission context : 1 signed delegation (targets {vault, USDC}, methods {harvest, transfer})`);

    // Estimate the relayer fee first — the estimate's `context` is the price-lock
    // quote we pass back into send. Uses a placeholder fee in the simulated batch.
    const estimateOp = buildEstimateUserOp(amountIn, permissionContext);
    const estimate = await getGasInUsdcEstimate(estimateOp, BASE_CHAIN_ID);
    console.log(
        `  estimate           : success=${estimate.success} requiredPaymentAmount=${estimate.usdcAtoms} atoms ($${estimate.usdc} USDC)` +
            (estimate.gasUsed ? ` gasUsed=${estimate.gasUsed}` : ""),
    );

    if (!estimate.success) {
        throw new Error(`relayer estimate failed (success=false): ${JSON.stringify(estimate.raw).slice(0, 300)}`);
    }

    const feeAmount = sizeFeeAmount(estimate.usdcAtoms);
    const {formatUsdc} = await import("./lib/oneshot.js");
    console.log(`  fee to pay         : ${feeAmount} atoms ($${formatUsdc(feeAmount)} USDC)  [required + buffer, capped]`);

    if (estimateOnly) {
        console.log("");
        console.log("  RELAY_ESTIMATE_ONLY=1 — stopping after the estimate. NOTHING submitted.");
        console.log(`  → required: ${estimate.usdcAtoms} atoms; would pay ${feeAmount} atoms; harvest amountIn=${amountIn}.`);
        console.log("─".repeat(72));
        return;
    }

    // Build the REAL batch with the sized fee, attach the price-lock context, send.
    const userOp = buildHarvestUserOp(amountIn, feeAmount, permissionContext);
    if (estimate.context !== undefined) userOp.context = estimate.context;

    const {operationId, txHash} = await submitUserOperation({userOp, chainId: BASE_CHAIN_ID});
    console.log("");
    console.log(`  ✓ submitted to 1Shot — operationId=${operationId}${txHash ? ` txHash=${txHash}` : ""}`);
    console.log(`    paid ~$${formatUsdc(feeAmount)} USDC fee from the Smart Account. Poll status via relayer_getStatus.`);
    console.log("─".repeat(72));
}

export async function relayHarvest(): Promise<void> {
    if (harvestPath() === "oneshot") {
        await runOneshotHarvest();
    } else {
        const code = await runDirectHarvest();
        if (code !== 0) process.exitCode = code;
    }
}

// Run only when invoked directly (not when imported by tests).
const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (invokedDirectly) {
    relayHarvest().catch((e) => {
        console.error(e instanceof Error ? e.message : e);
        process.exit(1);
    });
}
