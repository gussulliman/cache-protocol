/**
 * safe-tx-builder.ts — produce the Safe Transaction Builder JSONs that hand
 * `CacheSellerDelegation` off to the Safe and wire up its operators + the
 * vault keeper rotation.
 *
 * After the deploy script (contracts/script/DeployCacheSellerDelegation.s.sol)
 * lands the delegation on-chain with `owner = deployer`, Angus walks four Safe
 * transactions to take custody and set the operator surface. This script emits
 * one ready-to-import JSON per step into scripts/out/:
 *
 *   01-transfer-ownership.safe.json        delegation.transferOwnership(SAFE)
 *   02-set-operator-smart-account.safe.json delegation.setOperator(SMART_ACCOUNT, true)
 *   03-set-operator-node-identity.safe.json delegation.setOperator(NODE_IDENTITY, true)
 *   04-rotate-vault-keeper.safe.json       vault.setKeeper(SMART_ACCOUNT)
 *
 * (Step 1, transferOwnership, is technically a deployer-EOA tx — but emitting it
 * as a Safe-importable JSON keeps the whole hand-off in one reviewable place,
 * and the operator can run it via cast per LAUNCH_RUNBOOK Part 13 Step 3.)
 *
 * This script READS env + WRITES JSON. It sends no transaction and needs no
 * private keys — placeholders are fine for a dry pass.
 *
 * Env:
 *   DELEGATION_ADDRESS     — deployed CacheSellerDelegation (target of tx 1-3)
 *   SAFE_ADDRESS           — the Safe that becomes owner (tx 1) + signs tx 2-4
 *   SMART_ACCOUNT_ADDRESS  — MetaMask Smart Account operator + new vault keeper
 *   NODE_IDENTITY_ADDRESS  — libp2p node identity wallet (second operator)
 *   VAULT_ADDRESS          — cache. DIEM vault (target of tx 4)
 *
 * Run:  npm run safe-tx-builder
 */

import {writeFileSync, mkdirSync} from "node:fs";
import {dirname, join} from "node:path";
import {fileURLToPath, pathToFileURL} from "node:url";
import {encodeFunctionData, isAddress, getAddress, type Hex} from "viem";

export const BASE_CHAIN_ID = 8453;
export const SAFE_TX_BUILDER_VERSION = "1.16.5";

const PLACEHOLDER = "0x000000000000000000000000000000000000dead";
const ZERO = "0x0000000000000000000000000000000000000000";

// Minimal ABI fragments for the three methods we encode.
const TRANSFER_OWNERSHIP_ABI = [
    {type: "function", name: "transferOwnership", stateMutability: "nonpayable", inputs: [{name: "newOwner", type: "address"}], outputs: []},
] as const;
const SET_OPERATOR_ABI = [
    {type: "function", name: "setOperator", stateMutability: "nonpayable", inputs: [{name: "op", type: "address"}, {name: "enabled", type: "bool"}], outputs: []},
] as const;
const SET_KEEPER_ABI = [
    {type: "function", name: "setKeeper", stateMutability: "nonpayable", inputs: [{name: "newKeeper", type: "address"}], outputs: []},
] as const;

/** A single Safe Transaction Builder transaction (raw-calldata form). */
export type SafeTx = {
    to: Hex;
    value: string;
    data: Hex;
    contractMethod: null;
    contractInputsValues: null;
};

/** A Safe Transaction Builder batch JSON (the shape the Safe UI imports). */
export type SafeBatch = {
    version: string;
    chainId: string;
    createdAt: number;
    meta: {name: string; description: string; txBuilderVersion: string};
    transactions: SafeTx[];
};

export type BuildParams = {
    delegationAddress: string;
    safeAddress: string;
    smartAccountAddress: string;
    nodeIdentityAddress: string;
    vaultAddress: string;
    chainId?: number;
    /** Fixed unix seconds for deterministic output (tests). Defaults to now. */
    createdAt?: number;
};

/** All four batches, keyed by output basename (without `.safe.json`). */
export type BuiltSafeTxs = {
    "01-transfer-ownership": SafeBatch;
    "02-set-operator-smart-account": SafeBatch;
    "03-set-operator-node-identity": SafeBatch;
    "04-rotate-vault-keeper": SafeBatch;
};

function assertAddress(label: string, value: string): Hex {
    if (!isAddress(value)) throw new Error(`${label} must be a 20-byte 0x address, got: ${value}`);
    if (getAddress(value) === getAddress(ZERO)) throw new Error(`${label} must not be the zero address`);
    return getAddress(value) as Hex;
}

function singleTxBatch(params: {
    to: Hex;
    data: Hex;
    name: string;
    description: string;
    chainId: number;
    createdAt: number;
}): SafeBatch {
    return {
        version: "1.0",
        chainId: String(params.chainId),
        createdAt: params.createdAt,
        meta: {name: params.name, description: params.description, txBuilderVersion: SAFE_TX_BUILDER_VERSION},
        transactions: [
            {to: params.to, value: "0", data: params.data, contractMethod: null, contractInputsValues: null},
        ],
    };
}

/** delegation.transferOwnership(safe) */
export function buildTransferOwnership(params: BuildParams): SafeBatch {
    const delegation = assertAddress("DELEGATION_ADDRESS", params.delegationAddress);
    const safe = assertAddress("SAFE_ADDRESS", params.safeAddress);
    return singleTxBatch({
        to: delegation,
        data: encodeFunctionData({abi: TRANSFER_OWNERSHIP_ABI, functionName: "transferOwnership", args: [safe]}),
        name: "cache. delegation — transfer ownership to Safe",
        description: `CacheSellerDelegation(${delegation}).transferOwnership(${safe}). Hands custody of the seller façade to the Safe (single-step OZ Ownable).`,
        chainId: params.chainId ?? BASE_CHAIN_ID,
        createdAt: params.createdAt ?? Math.floor(Date.now() / 1000),
    });
}

/** delegation.setOperator(operator, true) */
export function buildSetOperator(params: BuildParams, operator: Hex, label: string): SafeBatch {
    const delegation = assertAddress("DELEGATION_ADDRESS", params.delegationAddress);
    return singleTxBatch({
        to: delegation,
        data: encodeFunctionData({abi: SET_OPERATOR_ABI, functionName: "setOperator", args: [operator, true]}),
        name: `cache. delegation — authorize ${label} operator`,
        description: `CacheSellerDelegation(${delegation}).setOperator(${operator}, true). Authorizes the ${label} as a tx-signing operator (never a custodian — USDC always routes to the immutable vault).`,
        chainId: params.chainId ?? BASE_CHAIN_ID,
        createdAt: params.createdAt ?? Math.floor(Date.now() / 1000),
    });
}

/** vault.setKeeper(smartAccount) */
export function buildRotateVaultKeeper(params: BuildParams): SafeBatch {
    const vault = assertAddress("VAULT_ADDRESS", params.vaultAddress);
    const smartAccount = assertAddress("SMART_ACCOUNT_ADDRESS", params.smartAccountAddress);
    return singleTxBatch({
        to: vault,
        data: encodeFunctionData({abi: SET_KEEPER_ABI, functionName: "setKeeper", args: [smartAccount]}),
        name: "cache. vault — rotate keeper to Smart Account",
        description: `DiemVault(${vault}).setKeeper(${smartAccount}). Points the harvest keeper role at the MetaMask Smart Account (owner can still harvest as fallback).`,
        chainId: params.chainId ?? BASE_CHAIN_ID,
        createdAt: params.createdAt ?? Math.floor(Date.now() / 1000),
    });
}

/** Build all four batches. */
export function buildAllSafeTxs(params: BuildParams): BuiltSafeTxs {
    const smartAccount = assertAddress("SMART_ACCOUNT_ADDRESS", params.smartAccountAddress);
    const nodeIdentity = assertAddress("NODE_IDENTITY_ADDRESS", params.nodeIdentityAddress);
    return {
        "01-transfer-ownership": buildTransferOwnership(params),
        "02-set-operator-smart-account": buildSetOperator(params, smartAccount, "Smart Account"),
        "03-set-operator-node-identity": buildSetOperator(params, nodeIdentity, "node identity"),
        "04-rotate-vault-keeper": buildRotateVaultKeeper(params),
    };
}

/** Build all four batches and write them to `outDir`. Returns the file paths. */
export function writeAllSafeTxs(params: BuildParams, outDir: string): string[] {
    const batches = buildAllSafeTxs(params);
    mkdirSync(outDir, {recursive: true});
    const paths: string[] = [];
    for (const [name, batch] of Object.entries(batches)) {
        const outPath = join(outDir, `${name}.safe.json`);
        writeFileSync(outPath, JSON.stringify(batch, null, 2) + "\n");
        paths.push(outPath);
    }
    return paths;
}

// ─── CLI entry point ─────────────────────────────────────────────────────────

function envAddr(name: string, fallback = PLACEHOLDER): {value: string; isPlaceholder: boolean} {
    const v = process.env[name];
    if (v && /^0x[0-9a-fA-F]{40}$/.test(v)) return {value: v, isPlaceholder: false};
    return {value: fallback, isPlaceholder: true};
}

function main() {
    const delegation = envAddr("DELEGATION_ADDRESS");
    const safe = envAddr("SAFE_ADDRESS");
    const smartAccount = envAddr("SMART_ACCOUNT_ADDRESS");
    const nodeIdentity = envAddr("NODE_IDENTITY_ADDRESS");
    const vault = envAddr("VAULT_ADDRESS", "0xa5A9E6D38Ff4b20e99f80039eD637EE1CC521cd2");

    const here = dirname(fileURLToPath(import.meta.url));
    const outDir = join(here, "out");
    const paths = writeAllSafeTxs(
        {
            delegationAddress: delegation.value,
            safeAddress: safe.value,
            smartAccountAddress: smartAccount.value,
            nodeIdentityAddress: nodeIdentity.value,
            vaultAddress: vault.value,
        },
        outDir,
    );

    const ph = (a: {isPlaceholder: boolean}) => (a.isPlaceholder ? "  ⚠ placeholder" : "");
    console.log("─".repeat(72));
    console.log("  cache. delegation hand-off — Safe Transaction Builder JSONs");
    console.log("─".repeat(72));
    console.log(`  delegation     : ${delegation.value}${ph(delegation)}`);
    console.log(`  Safe (owner)   : ${safe.value}${ph(safe)}`);
    console.log(`  Smart Account  : ${smartAccount.value}${ph(smartAccount)}`);
    console.log(`  node identity  : ${nodeIdentity.value}${ph(nodeIdentity)}`);
    console.log(`  vault          : ${vault.value}${vault.isPlaceholder ? "  ⚠ default" : ""}`);
    console.log("");
    for (const p of paths) console.log(`  → wrote ${p}`);
    console.log("");
    console.log("  Import each into Safe{Wallet} → Apps → Transaction Builder, review, sign.");
    console.log("  (tx 01 may instead be run from the deployer EOA via cast — see runbook Part 13 Step 3.)");
    console.log("─".repeat(72));
}

// Run main() only when invoked directly (not when imported by tests).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main();
}
