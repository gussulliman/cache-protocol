/**
 * sign-permission.ts — produce SIGNED ERC-7710/7715 permission contexts for the
 * KEEPER and SELLER-OPERATOR delegations.
 *
 * ── Why this exists (and supersedes grant-{keeper,seller}-permission.ts) ──────
 * grant-*-permission.ts emit Safe Transaction Builder JSON for an ON-CHAIN
 * `DelegationManager.delegate(delegation)` call. That is the WRONG execution
 * model for the current setup: the MetaMask Smart Account (Hybrid DeleGator) at
 * 0x12f6…109A is owned by the OPERATOR EOA (its owner() returns the operator),
 * NOT by the Safe. The standard MetaMask delegation flow is an OFF-CHAIN SIGNED
 * delegation: the delegator (the Smart Account, via its owner key) signs the
 * Delegation EIP-712, and the signed Delegation[] becomes the "permission
 * context" that the 1Shot relayer later redeems. No on-chain grant tx, no gas,
 * no Safe signature.
 *
 * This script rebuilds the same scoped delegations the grant scripts document
 * (via createKeeperDelegation / createSellerDelegation), signs each one as the
 * Smart Account using the operator key, and prints the ABI-encoded permission
 * context (a Delegation[]) — exactly the shape relay-harvest.ts /relay-settle.ts
 * read from KEEPER_PERMISSION_CONTEXT / SELLER_PERMISSION_CONTEXT.
 *
 * The grant-*-permission.ts scripts stay in place: they still document the scope
 * and feed verify-grants.ts. THIS is the actual grant path now.
 *
 * ── Signing API (MetaMask smart-accounts-kit ^1.5) ───────────────────────────
 * We build a Hybrid DeleGator account client with toMetaMaskSmartAccount():
 *
 *     toMetaMaskSmartAccount({
 *       client,                       // a viem PublicClient (chain = Base)
 *       implementation: Implementation.Hybrid,
 *       address: SMART_ACCOUNT,       // the ALREADY-DEPLOYED SA — no deployParams
 *       signer: { account },          // viem account from the operator key
 *     })
 *
 * then `account.signDelegation({ delegation, chainId })`. The kit signs the
 * SIGNABLE_DELEGATION_TYPED_DATA EIP-712 with `verifyingContract =
 * DelegationManager`, name "DelegationManager", version "1" — and because the
 * account is constructed from an explicit `address`, construction makes NO RPC
 * call and signing is fully local. The signature is a raw ECDSA sig from the
 * owner key, which the Hybrid DeleGator's ERC-1271 isValidSignature recovers and
 * checks against owner() at redemption time.
 *
 * ── Safety ───────────────────────────────────────────────────────────────────
 *   - The private key is ONLY read from env (OPERATOR_PRIVATE_KEY) and is NEVER
 *     printed. No key is hardcoded.
 *   - NO transaction is sent: no writeContract / sendTransaction /
 *     sendUserOperation. Signing only. The single network dependency is a
 *     read-only RPC URL used to construct the viem client (and not even read).
 *
 * Env:
 *   OPERATOR_PRIVATE_KEY  — the Smart Account's owner signer (REQUIRED)
 *   SMART_ACCOUNT_ADDRESS — Hybrid DeleGator (delegator); default 0x12f6…109A
 *   SESSION_KEY_ADDRESS   — 1Shot relayer EOA (delegate); default 0x26a5…199a
 *   VAULT_ADDRESS         — keeper target; default 0xa5A9…1cd2
 *   SELLER_CONTRACT / CACHE_SELLER_DELEGATION(_ADDRESS) — seller target; default 0x1da1…D31B
 *   BASE_RPC_URL          — read-only RPC for client construction (default public Base)
 *   EXPIRY_DAYS           — grant lifetime in days (default 30, max 30)
 *
 * Run (the operator key lives in Railway, not on this machine):
 *   railway run npm run sign-permission
 */

import {mkdirSync, writeFileSync} from "node:fs";
import {dirname, join} from "node:path";
import {fileURLToPath} from "node:url";
import {
    createKeeperDelegation,
    createSellerDelegation,
    encodePermissionContext,
    getSmartAccountEnvironment,
    KEEPER_SELECTORS,
    SELLER_SELECTORS,
    BASE_CHAIN_ID,
    type Hex,
} from "./lib/smart-account.js";

// ── Deployed defaults (Base mainnet, 2026-06) ────────────────────────────────
// Real addresses, used when the env var is unset. Kept in lockstep with
// grant-keeper-permission.ts / grant-seller-permission.ts (provenance there).
// Unlike the grant scripts, SESSION_KEY now HAS a real default — the 1Shot
// relayer EOA — because a signed context is only useful once the delegate is
// the real redeemer.
const DEFAULT_SMART_ACCOUNT = "0x12f66323B50F10f51b1D69E1B9FcF1E6668d109A";
const DEFAULT_SESSION_KEY = "0x26a529124f0bbf9af9d8f9f84a43efe47cf1199a";
const DEFAULT_VAULT = "0xa5A9E6D38Ff4b20e99f80039eD637EE1CC521cd2";
const DEFAULT_SELLER_DELEGATION = "0x1da1b8cA738635bB489b04A7395ec9859Ea6D31B";

// A public Base RPC is fine: the client is used only to construct the account
// object (no read happens). Override via BASE_RPC_URL for a private endpoint.
const DEFAULT_BASE_RPC_URL = "https://mainnet.base.org";

function addr(name: string, fallback: string): string {
    const v = process.env[name];
    if (v && /^0x[0-9a-fA-F]{40}$/.test(v)) return v;
    return fallback;
}

/** Seller target accepts either SELLER_CONTRACT or CACHE_SELLER_DELEGATION(_ADDRESS). */
function sellerAddr(): string {
    for (const name of ["SELLER_CONTRACT", "CACHE_SELLER_DELEGATION", "CACHE_SELLER_DELEGATION_ADDRESS"]) {
        const v = process.env[name];
        if (v && /^0x[0-9a-fA-F]{40}$/.test(v)) return v;
    }
    return DEFAULT_SELLER_DELEGATION;
}

function expiryDays(): number {
    const raw = process.env.EXPIRY_DAYS;
    const n = raw ? Number(raw) : 30;
    if (!Number.isFinite(n) || n <= 0) return 30;
    return Math.min(n, 30);
}

function requirePrivateKey(): Hex {
    const raw = process.env.OPERATOR_PRIVATE_KEY;
    if (!raw) {
        throw new Error(
            "OPERATOR_PRIVATE_KEY is required — it is the Smart Account's owner signer. " +
                "Run via `railway run npm run sign-permission` where the key lives. " +
                "(The key is only read, never printed, and no transaction is sent.)",
        );
    }
    const key = raw.startsWith("0x") ? raw : `0x${raw}`;
    if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
        // Deliberately do NOT echo the value.
        throw new Error("OPERATOR_PRIVATE_KEY must be a 32-byte hex private key (0x + 64 hex chars).");
    }
    return key as Hex;
}

/**
 * Sign a delegation as the (already-deployed) Hybrid DeleGator Smart Account.
 *
 * Uses toMetaMaskSmartAccount({address}) so construction makes no RPC call, then
 * account.signDelegation(). Returns the same Delegation with `.signature` filled.
 * viem + the kit are imported lazily so this module stays import-safe.
 */
async function signAsSmartAccount(opts: {
    delegation: import("@metamask/smart-accounts-kit").Delegation;
    privateKey: Hex;
    smartAccount: string;
    rpcUrl: string;
    chainId: number;
}): Promise<import("@metamask/smart-accounts-kit").Delegation> {
    const {createPublicClient, http} = await import("viem");
    const {privateKeyToAccount} = await import("viem/accounts");
    const {base} = await import("viem/chains");
    const {toMetaMaskSmartAccount, Implementation} = await import("@metamask/smart-accounts-kit");

    const account = privateKeyToAccount(opts.privateKey);
    const client = createPublicClient({chain: base, transport: http(opts.rpcUrl)});

    // address-only construction → no factory/counterfactual lookup, no RPC call.
    const smartAccount = await toMetaMaskSmartAccount({
        client,
        implementation: Implementation.Hybrid,
        address: opts.smartAccount as Hex,
        signer: {account},
        environment: getSmartAccountEnvironment(opts.chainId),
    });

    // signDelegation drops any existing signature, signs the EIP-712, returns the sig.
    const signature = (await smartAccount.signDelegation({
        delegation: opts.delegation,
        chainId: opts.chainId,
    })) as Hex;

    return {...opts.delegation, signature};
}

async function main() {
    const privateKey = requirePrivateKey();
    const smartAccount = addr("SMART_ACCOUNT_ADDRESS", DEFAULT_SMART_ACCOUNT);
    const sessionKey = addr("SESSION_KEY_ADDRESS", DEFAULT_SESSION_KEY);
    const vault = addr("VAULT_ADDRESS", DEFAULT_VAULT);
    const seller = sellerAddr();
    const rpcUrl = process.env.BASE_RPC_URL || DEFAULT_BASE_RPC_URL;
    const days = expiryDays();
    const expirySeconds = days * 24 * 60 * 60;

    // 1) Rebuild the SAME scoped delegations the grant scripts document.
    const keeperDelegation = createKeeperDelegation({
        from: smartAccount,
        to: sessionKey,
        vaultAddress: vault,
        expirySeconds,
        chainId: BASE_CHAIN_ID,
    });
    const sellerDelegation = createSellerDelegation({
        from: smartAccount,
        to: sessionKey,
        cacheSellerDelegationAddress: seller,
        expirySeconds,
        chainId: BASE_CHAIN_ID,
    });

    // 2) Sign each as the Smart Account (operator key), then ABI-encode as a
    //    Delegation[] permission context.
    const keeperSigned = await signAsSmartAccount({delegation: keeperDelegation, privateKey, smartAccount, rpcUrl, chainId: BASE_CHAIN_ID});
    const sellerSigned = await signAsSmartAccount({delegation: sellerDelegation, privateKey, smartAccount, rpcUrl, chainId: BASE_CHAIN_ID});

    const keeperContext = encodePermissionContext(keeperSigned);
    const sellerContext = encodePermissionContext(sellerSigned);

    // 3) Persist to scripts/out (gitignored: these are signed secrets-ish blobs).
    const here = dirname(fileURLToPath(import.meta.url));
    const outDir = join(here, "out");
    mkdirSync(outDir, {recursive: true});
    const keeperPath = join(outDir, "keeper-permission-context.txt");
    const sellerPath = join(outDir, "seller-permission-context.txt");
    writeFileSync(keeperPath, keeperContext + "\n");
    writeFileSync(sellerPath, sellerContext + "\n");

    const env = getSmartAccountEnvironment(BASE_CHAIN_ID);

    console.log("─".repeat(72));
    console.log("  cache. ERC-7710/7715 SIGNED permission contexts");
    console.log("  (off-chain delegation, signed by the Smart Account owner — no tx, no gas)");
    console.log("─".repeat(72));
    console.log(`  Smart Account (delegator) : ${smartAccount}`);
    console.log(`  signer                    : Hybrid DeleGator owner (operator key, redacted)`);
    console.log(`  session key (delegate)    : ${sessionKey}`);
    console.log(`  DelegationManager (domain): ${env.DelegationManager}`);
    console.log(`  expiry                    : ${days} days`);
    console.log("");
    console.log(`  KEEPER  → target ${vault}`);
    console.log(`           selectors ${KEEPER_SELECTORS.join(", ")}`);
    console.log(`           caveats ${keeperSigned.caveats.length} | signature ${sigPreview(keeperSigned.signature)}`);
    console.log("");
    console.log(`  SELLER  → target ${seller}`);
    console.log(`           selectors ${SELLER_SELECTORS.join(", ")}`);
    console.log(`           caveats ${sellerSigned.caveats.length} | signature ${sigPreview(sellerSigned.signature)}`);
    console.log("");
    console.log(`  → wrote ${keeperPath}`);
    console.log(`  → wrote ${sellerPath}`);
    console.log("─".repeat(72));
    console.log("  Copy these into the relayer env (Railway):");
    console.log("");
    console.log(`KEEPER_PERMISSION_CONTEXT=${keeperContext}`);
    console.log("");
    console.log(`SELLER_PERMISSION_CONTEXT=${sellerContext}`);
    console.log("─".repeat(72));
}

/** Show only the signature length + a short prefix — never the key, and never claim a real sig is empty. */
function sigPreview(sig: string): string {
    if (!sig || sig === "0x") return "0x (UNSIGNED — something is wrong)";
    const bytes = (sig.length - 2) / 2;
    return `${sig.slice(0, 12)}… (${bytes} bytes)`;
}

main().catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
});
