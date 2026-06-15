/**
 * smart-account.ts — helpers for cache.'s MetaMask Smart Account keeper.
 *
 * Thin wrapper around `@metamask/smart-accounts-kit` covering the on-chain
 * pieces of the TIER2A hackathon entry (MetaMask × 1Shot × Venice AI):
 *
 *   - build a `function-call` ERC-7715 delegation scoped to vault.harvest(uint256)
 *     (the keeper role)
 *   - build the same shape scoped to cacheSellerDelegation's four lifecycle
 *     functions (the seller-operator role)
 *   - wrap a delegation as Safe Transaction Builder JSON the operator can import
 *     into the Safe UI and sign
 *   - decode a permission context for debugging in tests
 *
 * Design notes:
 *   - LAZY by construction. We do NOT import viem (or lib/viem.ts / lib/env.ts)
 *     at module load, so `tsc --noEmit` and `node --test` never need env vars or
 *     a chain. viem helpers (encodeFunctionData, decode) are imported INSIDE the
 *     functions that need them.
 *   - The MetaMask Solidity framework ships as a git repo, NOT npm — only the
 *     TS kit (`@metamask/smart-accounts-kit`) is on npm. The on-chain enforcer
 *     and DelegationManager addresses come from getSmartAccountsEnvironment().
 */

import {createRequire} from "node:module";
import {
    createDelegation,
    getSmartAccountsEnvironment,
    ScopeType,
    type Delegation,
    type SmartAccountsEnvironment,
} from "@metamask/smart-accounts-kit";

// Re-export the relayer JSON serializer here so the delegation builders and their
// serializer live behind one import. It is defined in lib/oneshot.ts (also
// env-free, node:crypto only) — the single source of truth for the wire format.
export {toRelayerJson} from "./oneshot.js";

// ─── Constants ──────────────────────────────────────────────────────────────

/** Base mainnet chain id. */
export const BASE_CHAIN_ID = 8453;

/** Hard ceiling on a grant's lifetime (spec §2: ≤30 days default). */
export const MAX_EXPIRY_SECONDS = 30 * 24 * 60 * 60; // 30 days

/** Default grant lifetime when a caller omits `expirySeconds`. */
export const DEFAULT_EXPIRY_SECONDS = MAX_EXPIRY_SECONDS;

/** The single keeper method the keeper grant authorises. */
export const KEEPER_SELECTORS = ["harvest(uint256)"] as const;

/**
 * The COMBINED keeper+fee selectors. The public 1Shot relayer is paid by
 * including a USDC `transfer(feeCollector, fee)` AS AN EXECUTION in the same batch
 * as `harvest(amountIn)`, run as the Smart Account. So the single delegation that
 * authorizes a relayed harvest must allow BOTH methods (across the vault + USDC
 * targets — see createKeeperFeeDelegation).
 *
 * `transfer(address,uint256)` is the canonical ERC-20 selector (0xa9059cbb).
 */
export const KEEPER_FEE_SELECTORS = ["harvest(uint256)", "transfer(address,uint256)"] as const;

/**
 * The four CacheSellerDelegation lifecycle functions the seller-operator grant
 * authorises. Signatures match contracts/src/CacheSellerDelegation.sol and its
 * AntseedSellerDelegation parent exactly — keep these in lockstep with the
 * Solidity or the on-chain AllowedMethodsEnforcer will reject the call.
 */
export const SELLER_SELECTORS = [
    "reserve(address,bytes32,uint128,uint256,bytes)",
    "topUp(bytes32,uint128,bytes,bytes,uint128,uint256,bytes)",
    "settle(bytes32,uint128,bytes,bytes)",
    "close(bytes32,uint128,bytes,bytes)",
] as const;

/**
 * COMBINED seller+fee selectors — the four seller-lifecycle functions PLUS the
 * ERC-20 `transfer` used to pay the public 1Shot relayer in-band, exactly like
 * KEEPER_FEE_SELECTORS. (Same in-band-fee model as the relayed harvest.)
 */
export const SELLER_FEE_SELECTORS = [...SELLER_SELECTORS, "transfer(address,uint256)"] as const;

export type Hex = `0x${string}`;

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

// ─── Validation helpers ───────────────────────────────────────────────────────

function isHexAddress(value: string): value is Hex {
    return /^0x[0-9a-fA-F]{40}$/.test(value);
}

function assertAddress(label: string, value: string): asserts value is Hex {
    if (!isHexAddress(value)) {
        throw new Error(`${label} must be a 0x-prefixed 20-byte address, got: ${value}`);
    }
    if (value.toLowerCase() === ZERO_ADDRESS) {
        throw new Error(`${label} must not be the zero address`);
    }
}

/**
 * Validate an expiry window and translate it into the absolute timestamps the
 * TimestampEnforcer wants. `nowSeconds` is injectable so tests are deterministic.
 */
function resolveExpiry(expirySeconds: number, nowSeconds: number): {
    afterThreshold: number;
    beforeThreshold: number;
} {
    if (!Number.isFinite(expirySeconds) || !Number.isInteger(expirySeconds)) {
        throw new Error(`expirySeconds must be a whole number of seconds, got: ${expirySeconds}`);
    }
    if (expirySeconds <= 0) {
        throw new Error(`expirySeconds must be > 0 (a grant that is already expired is useless), got: ${expirySeconds}`);
    }
    if (expirySeconds > MAX_EXPIRY_SECONDS) {
        throw new Error(
            `expirySeconds must be <= ${MAX_EXPIRY_SECONDS} (30 days); a longer-lived grant widens the blast radius. Got: ${expirySeconds}`,
        );
    }
    return {
        // afterThreshold 0 → valid immediately. beforeThreshold → hard expiry.
        afterThreshold: 0,
        beforeThreshold: nowSeconds + expirySeconds,
    };
}

// ─── Environment ──────────────────────────────────────────────────────────────

/**
 * Resolve the MetaMask Smart Accounts environment for a chain — the deployed
 * DelegationManager, EntryPoint, implementations and caveat-enforcer addresses.
 * Pure (no network), so it is safe in tests.
 */
export function getSmartAccountEnvironment(chainId: number = BASE_CHAIN_ID): SmartAccountsEnvironment {
    return getSmartAccountsEnvironment(chainId);
}

// ─── Delegation builders ────────────────────────────────────────────────────────

export type CreateKeeperDelegationParams = {
    /** Smart Account that holds the grant (the delegator). */
    from: string;
    /** Session key that may redeem — typically 1Shot's relayer EOA (the delegate). */
    to: string;
    /** The cache. DIEM vault — the only allowed target. */
    vaultAddress: string;
    /** Grant lifetime in seconds (≤30 days). Defaults to 30 days. */
    expirySeconds?: number;
    /** Chain id; defaults to Base mainnet. */
    chainId?: number;
    /** Injected "now" (unix seconds) for deterministic tests. Defaults to wall-clock. */
    nowSeconds?: number;
};

/**
 * Build a `function-call` delegation scoped to `vault.harvest(uint256)`,
 * target-locked to `vaultAddress` and time-bounded by a TimestampEnforcer.
 *
 * Returns the unsigned MetaMask Delegation object (signature is `0x` until the
 * Safe signs it). The on-chain caveats produced are:
 *   - AllowedTargetsEnforcer  → only `vaultAddress`
 *   - AllowedMethodsEnforcer  → only `harvest(uint256)`
 *   - TimestampEnforcer       → expires at now + expirySeconds
 */
export function createKeeperDelegation(params: CreateKeeperDelegationParams): Delegation {
    const {
        from,
        to,
        vaultAddress,
        expirySeconds = DEFAULT_EXPIRY_SECONDS,
        chainId = BASE_CHAIN_ID,
        nowSeconds = Math.floor(Date.now() / 1000),
    } = params;

    assertAddress("from (Smart Account)", from);
    assertAddress("to (session key)", to);
    assertAddress("vaultAddress", vaultAddress);

    const {afterThreshold, beforeThreshold} = resolveExpiry(expirySeconds, nowSeconds);
    const environment = getSmartAccountEnvironment(chainId);

    return createDelegation({
        environment,
        from: from as Hex,
        to: to as Hex,
        scope: {
            type: ScopeType.FunctionCall,
            targets: [vaultAddress as Hex],
            selectors: [...KEEPER_SELECTORS],
        },
        caveats: [{type: "timestamp", afterThreshold, beforeThreshold}],
    });
}

export type CreateSellerDelegationParams = {
    from: string;
    to: string;
    /** The CacheSellerDelegation contract — the only allowed target. */
    cacheSellerDelegationAddress: string;
    expirySeconds?: number;
    chainId?: number;
    nowSeconds?: number;
};

/**
 * Build a `function-call` delegation scoped to the four CacheSellerDelegation
 * lifecycle functions (reserve/topUp/settle/close), target-locked and
 * time-bounded — the seller-operator role. Same shape as the keeper grant.
 */
export function createSellerDelegation(params: CreateSellerDelegationParams): Delegation {
    const {
        from,
        to,
        cacheSellerDelegationAddress,
        expirySeconds = DEFAULT_EXPIRY_SECONDS,
        chainId = BASE_CHAIN_ID,
        nowSeconds = Math.floor(Date.now() / 1000),
    } = params;

    assertAddress("from (Smart Account)", from);
    assertAddress("to (session key)", to);
    assertAddress("cacheSellerDelegationAddress", cacheSellerDelegationAddress);

    const {afterThreshold, beforeThreshold} = resolveExpiry(expirySeconds, nowSeconds);
    const environment = getSmartAccountEnvironment(chainId);

    return createDelegation({
        environment,
        from: from as Hex,
        to: to as Hex,
        scope: {
            type: ScopeType.FunctionCall,
            targets: [cacheSellerDelegationAddress as Hex],
            selectors: [...SELLER_SELECTORS],
        },
        caveats: [{type: "timestamp", afterThreshold, beforeThreshold}],
    });
}

// ─── Combined keeper + relayer-fee delegation ──────────────────────────────────

/** USDC on Base (6 decimals) — the fee-transfer target in the combined delegation. */
export const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

export type CreateKeeperFeeDelegationParams = {
    /** Smart Account that holds the grant (the delegator). */
    from: string;
    /** Session key that may redeem — the 1Shot relayer EOA (the delegate). */
    to: string;
    /** The cache. DIEM vault — target of harvest(uint256). */
    vaultAddress: string;
    /** USDC token — target of the relayer-fee transfer(address,uint256). Defaults to USDC on Base. */
    usdcAddress?: string;
    /** Grant lifetime in seconds (≤30 days). Defaults to 30 days. */
    expirySeconds?: number;
    /** Chain id; defaults to Base mainnet. */
    chainId?: number;
    /** Injected "now" (unix seconds) for deterministic tests. Defaults to wall-clock. */
    nowSeconds?: number;
};

/**
 * Build the SINGLE combined delegation that authorizes a RELAYED harvest through
 * the public 1Shot relayer. It is a `function-call` delegation scoped to TWO
 * targets — the vault and USDC — and TWO selectors — `harvest(uint256)` and
 * `transfer(address,uint256)` — so the session key can, as the Smart Account,
 * run the batch `[ USDC.transfer(feeCollector, fee), vault.harvest(amountIn) ]`.
 *
 * ┌─ SECURITY (Gus's decision) ────────────────────────────────────────────────┐
 * │ This combined delegation lets the session key (the 1Shot relayer EOA) make  │
 * │ the Smart Account call harvest(vault) OR transfer ANY ERC-20 the SA holds   │
 * │ on the USDC contract — i.e. move the SA's USDC (and, were it held there,    │
 * │ vDIEM via the same selector on that token, but the target is locked to USDC │
 * │ here). The BLAST RADIUS is therefore bounded to the SA's OWN small USDC      │
 * │ balance (Gus funded it with ~$5) plus its ≈0 vDIEM — NOT the vault's funds.  │
 * │ The relayer fee is paid from the SA's USDC, NEVER from the vault. This is    │
 * │ acceptable by design. (AllowedTargetsEnforcer locks targets to {vault,USDC}; │
 * │ AllowedMethodsEnforcer locks methods to {harvest, transfer}; TimestampEnforcer│
 * │ caps the lifetime ≤30 days. The SA never holds vault assets.)                │
 * └────────────────────────────────────────────────────────────────────────────┘
 *
 * Returns the UNSIGNED Delegation (signature is `0x`); sign it as the Smart
 * Account (toMetaMaskSmartAccount(...).signDelegation), then place the signed
 * OBJECT — run through toRelayerJson — into the relayer's permissionContext array.
 */
export function createKeeperFeeDelegation(params: CreateKeeperFeeDelegationParams): Delegation {
    const {
        from,
        to,
        vaultAddress,
        usdcAddress = USDC_BASE,
        expirySeconds = DEFAULT_EXPIRY_SECONDS,
        chainId = BASE_CHAIN_ID,
        nowSeconds = Math.floor(Date.now() / 1000),
    } = params;

    assertAddress("from (Smart Account)", from);
    assertAddress("to (session key)", to);
    assertAddress("vaultAddress", vaultAddress);
    assertAddress("usdcAddress", usdcAddress);

    const {afterThreshold, beforeThreshold} = resolveExpiry(expirySeconds, nowSeconds);
    const environment = getSmartAccountEnvironment(chainId);

    return createDelegation({
        environment,
        from: from as Hex,
        to: to as Hex,
        scope: {
            type: ScopeType.FunctionCall,
            targets: [vaultAddress as Hex, usdcAddress as Hex],
            selectors: [...KEEPER_FEE_SELECTORS],
        },
        caveats: [{type: "timestamp", afterThreshold, beforeThreshold}],
    });
}

export type CreateSellerFeeDelegationParams = {
    from: string;
    to: string;
    /** The CacheSellerDelegation contract — target of the four lifecycle methods. */
    cacheSellerDelegationAddress: string;
    /** USDC token — target of the relayer-fee transfer. Defaults to USDC on Base. */
    usdcAddress?: string;
    expirySeconds?: number;
    chainId?: number;
    nowSeconds?: number;
};

/**
 * Combined seller+fee delegation — the seller analog of createKeeperFeeDelegation.
 * Scoped to TWO targets {CacheSellerDelegation, USDC} and the seller selectors
 * plus `transfer`, so a relayed settle can pay the public relayer in-band from
 * the Smart Account's own USDC. Same bounded blast radius / security rationale.
 */
export function createSellerFeeDelegation(params: CreateSellerFeeDelegationParams): Delegation {
    const {
        from,
        to,
        cacheSellerDelegationAddress,
        usdcAddress = USDC_BASE,
        expirySeconds = DEFAULT_EXPIRY_SECONDS,
        chainId = BASE_CHAIN_ID,
        nowSeconds = Math.floor(Date.now() / 1000),
    } = params;

    assertAddress("from (Smart Account)", from);
    assertAddress("to (session key)", to);
    assertAddress("cacheSellerDelegationAddress", cacheSellerDelegationAddress);
    assertAddress("usdcAddress", usdcAddress);

    const {afterThreshold, beforeThreshold} = resolveExpiry(expirySeconds, nowSeconds);
    const environment = getSmartAccountEnvironment(chainId);

    return createDelegation({
        environment,
        from: from as Hex,
        to: to as Hex,
        scope: {
            type: ScopeType.FunctionCall,
            targets: [cacheSellerDelegationAddress as Hex, usdcAddress as Hex],
            selectors: [...SELLER_FEE_SELECTORS],
        },
        caveats: [{type: "timestamp", afterThreshold, beforeThreshold}],
    });
}

// ─── Safe Transaction Builder encoding ─────────────────────────────────────────

/**
 * Safe Transaction Builder JSON — the shape the Safe{Wallet} UI's "Transaction
 * Builder" app imports. The operator loads this file, reviews the decoded call,
 * and signs with the Safe owners.
 *
 * See https://help.safe.global/en/articles/40841-transaction-builder
 */
export type SafeTransactionBuilderJson = {
    version: string;
    chainId: string;
    createdAt: number;
    meta: {
        name: string;
        description: string;
        txBuilderVersion: string;
    };
    transactions: Array<{
        to: Hex;
        value: string;
        data: Hex;
        contractMethod: null;
        contractInputsValues: null;
    }>;
};

export type EncodeForSafeParams = {
    delegation: Delegation;
    /** Granting Safe (the vault owner). */
    safeAddress: string;
    /** DelegationManager that records the grant. Defaults to the chain's env value. */
    delegationManager?: string;
    chainId?: number;
    /** Human-readable batch name shown in the Safe UI. */
    name?: string;
    description?: string;
    createdAt?: number;
};

/**
 * Wrap a delegation as Safe Transaction Builder JSON. The transaction is a call
 * to `DelegationManager.delegate(Delegation)` — the on-chain way a contract
 * account (the Safe-owned Smart Account) records a delegation it has authored.
 *
 * Only `to` (DelegationManager) and `data` (encoded `delegate(...)` calldata)
 * matter for signing; `value` is 0 and the contractMethod/inputs are left null
 * because we pass raw calldata (the Safe UI accepts either form).
 */
export function encodeForSafeTransactionBuilder(params: EncodeForSafeParams): SafeTransactionBuilderJson {
    const {
        delegation,
        safeAddress,
        chainId = BASE_CHAIN_ID,
        name = "cache. ERC-7715 permission grant",
        description = "Grant a scoped, time-bounded function-call permission from the cache. Smart Account.",
        createdAt = Math.floor(Date.now() / 1000),
    } = params;

    assertAddress("safeAddress", safeAddress);

    const environment = getSmartAccountEnvironment(chainId);
    const delegationManager = (params.delegationManager ?? environment.DelegationManager) as Hex;
    assertAddress("delegationManager", delegationManager);

    // The kit's encodeDelegation is the canonical ABI encoding of a Delegation.
    // We wrap it in a `delegate(Delegation)` call on the DelegationManager.
    const data = encodeDelegateCalldata(delegation);

    return {
        version: "1.0",
        chainId: String(chainId),
        createdAt,
        meta: {
            name,
            description,
            txBuilderVersion: "1.16.5",
        },
        transactions: [
            {
                to: delegationManager,
                value: "0",
                data,
                contractMethod: null,
                contractInputsValues: null,
            },
        ],
    };
}

/**
 * Encode `delegate((address,address,bytes32,(address,bytes,bytes)[],uint256,bytes))`
 * calldata for the DelegationManager. viem is imported lazily so this module is
 * env-free at load time.
 */
function encodeDelegateCalldata(delegation: Delegation): Hex {
    const {encodeFunctionData} = requireViem();
    return encodeFunctionData({
        abi: DELEGATION_MANAGER_ABI,
        functionName: "delegate",
        args: [delegationToTuple(delegation)],
    }) as Hex;
}

/** ABI components of the Delegation struct (matches the framework's struct order). */
const DELEGATION_COMPONENTS = [
    {name: "delegate", type: "address"},
    {name: "delegator", type: "address"},
    {name: "authority", type: "bytes32"},
    {
        name: "caveats",
        type: "tuple[]",
        components: [
            {name: "enforcer", type: "address"},
            {name: "terms", type: "bytes"},
            {name: "args", type: "bytes"},
        ],
    },
    {name: "salt", type: "uint256"},
    {name: "signature", type: "bytes"},
] as const;

/** Minimal ABI fragment for the `delegate(Delegation)` call we encode. */
const DELEGATION_MANAGER_ABI = [
    {
        type: "function",
        name: "delegate",
        stateMutability: "nonpayable",
        inputs: [{name: "delegation", type: "tuple", components: DELEGATION_COMPONENTS}],
        outputs: [],
    },
] as const;

/** ABI parameter for an array of Delegations — a permission context. */
const PERMISSION_CONTEXT_ABI = [{name: "delegations", type: "tuple[]", components: DELEGATION_COMPONENTS}] as const;

function delegationToTuple(d: Delegation) {
    return {
        delegate: d.delegate,
        delegator: d.delegator,
        authority: d.authority,
        caveats: d.caveats.map((c) => ({enforcer: c.enforcer, terms: c.terms, args: c.args})),
        salt: BigInt(d.salt),
        signature: d.signature,
    };
}

// ─── Permission-context decoding (debugging) ───────────────────────────────────

/**
 * Decode an ABI-encoded permission context (an encoded `Delegation[]`) back into
 * Delegation objects. Used in tests to round-trip a known-good context and prove
 * the encode path is reversible. viem/kit imported lazily.
 */
export function decodePermissionContext(context: Hex): Delegation[] {
    const {decodeAbiParameters} = requireViem();
    const [decoded] = decodeAbiParameters(PERMISSION_CONTEXT_ABI, context);
    return (decoded as readonly DecodedDelegation[]).map((d) => ({
        delegate: d.delegate,
        delegator: d.delegator,
        authority: d.authority,
        caveats: d.caveats.map((c) => ({enforcer: c.enforcer, terms: c.terms, args: c.args})),
        // salt comes back as a bigint; normalise to the Hex shape Delegation uses.
        salt: (`0x${d.salt.toString(16)}`) as Hex,
        signature: d.signature,
    }));
}

/**
 * Encode a single delegation as a permission context (`Delegation[]`) — the
 * inverse used by decodePermissionContext, exposed for symmetry in tests.
 */
export function encodePermissionContext(delegation: Delegation): Hex {
    const {encodeAbiParameters} = requireViem();
    return encodeAbiParameters(PERMISSION_CONTEXT_ABI, [[delegationToTuple(delegation)]]) as Hex;
}

type DecodedDelegation = {
    delegate: Hex;
    delegator: Hex;
    authority: Hex;
    caveats: readonly {enforcer: Hex; terms: Hex; args: Hex}[];
    salt: bigint;
    signature: Hex;
};

// ─── Lazy require shim (viem only) ──────────────────────────────────────────────
//
// viem itself reads no env vars, but the spec asks us to keep heavy imports out
// of module-load so `tsc --noEmit` and `node --test` stay light. We load viem on
// first use via createRequire (a node builtin import, env-free).

type ViemModule = typeof import("viem");

let cachedViem: ViemModule | undefined;

function requireViem(): ViemModule {
    if (!cachedViem) {
        const req = createRequire(import.meta.url);
        cachedViem = req("viem") as ViemModule;
    }
    return cachedViem;
}
