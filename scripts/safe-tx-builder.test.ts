/**
 * safe-tx-builder.test.ts — unit tests for the Safe Transaction Builder JSON
 * producer (safe-tx-builder.ts). node:test, no chain, no env vars.
 *
 * The builders are pure: address-in → Safe-batch-JSON out. We assert the batch
 * shape, the encoded selectors + args, and the per-tx targets. A fixed
 * `createdAt` keeps output deterministic. File writing is exercised against a
 * tmp dir.
 *
 * Run:  node --test --import tsx/esm safe-tx-builder.test.ts
 */

import {test, describe} from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync, readFileSync, existsSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {toFunctionSelector, decodeFunctionData, getAddress} from "viem";
import {
    buildTransferOwnership,
    buildSetOperator,
    buildRotateVaultKeeper,
    buildAllSafeTxs,
    writeAllSafeTxs,
    BASE_CHAIN_ID,
    SAFE_TX_BUILDER_VERSION,
    type BuildParams,
} from "./safe-tx-builder.js";

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const DELEGATION = "0x1111111111111111111111111111111111111111";
const SAFE = "0x2222222222222222222222222222222222222222";
const SMART_ACCOUNT = "0x3333333333333333333333333333333333333333";
const NODE_IDENTITY = "0x4444444444444444444444444444444444444444";
const VAULT = "0xa5A9E6D38Ff4b20e99f80039eD637EE1CC521cd2";
const ZERO = "0x0000000000000000000000000000000000000000";

const CREATED_AT = 1_780_000_000;

const PARAMS: BuildParams = {
    delegationAddress: DELEGATION,
    safeAddress: SAFE,
    smartAccountAddress: SMART_ACCOUNT,
    nodeIdentityAddress: NODE_IDENTITY,
    vaultAddress: VAULT,
    createdAt: CREATED_AT,
};

const TRANSFER_OWNERSHIP_ABI = [
    {type: "function", name: "transferOwnership", stateMutability: "nonpayable", inputs: [{name: "newOwner", type: "address"}], outputs: []},
] as const;
const SET_OPERATOR_ABI = [
    {type: "function", name: "setOperator", stateMutability: "nonpayable", inputs: [{name: "op", type: "address"}, {name: "enabled", type: "bool"}], outputs: []},
] as const;
const SET_KEEPER_ABI = [
    {type: "function", name: "setKeeper", stateMutability: "nonpayable", inputs: [{name: "newKeeper", type: "address"}], outputs: []},
] as const;

function assertValidBatchShape(batch: any) {
    assert.equal(batch.version, "1.0");
    assert.equal(batch.chainId, String(BASE_CHAIN_ID));
    assert.equal(batch.createdAt, CREATED_AT);
    assert.equal(batch.meta.txBuilderVersion, SAFE_TX_BUILDER_VERSION);
    assert.equal(typeof batch.meta.name, "string");
    assert.equal(typeof batch.meta.description, "string");
    assert.equal(batch.transactions.length, 1);
    const tx = batch.transactions[0];
    assert.equal(tx.value, "0");
    assert.equal(tx.contractMethod, null);
    assert.equal(tx.contractInputsValues, null);
    assert.match(tx.data, /^0x[0-9a-fA-F]+$/);
}

// ─── transferOwnership ────────────────────────────────────────────────────────

describe("buildTransferOwnership", () => {
    test("produces a valid single-tx Safe batch", () => {
        assertValidBatchShape(buildTransferOwnership(PARAMS));
    });

    test("targets the delegation and encodes transferOwnership(safe)", () => {
        const tx = buildTransferOwnership(PARAMS).transactions[0];
        assert.equal(getAddress(tx.to), getAddress(DELEGATION), "target == delegation");
        assert.ok(tx.data.toLowerCase().startsWith(toFunctionSelector("transferOwnership(address)").toLowerCase()));
        const {functionName, args} = decodeFunctionData({abi: TRANSFER_OWNERSHIP_ABI, data: tx.data});
        assert.equal(functionName, "transferOwnership");
        assert.equal(getAddress(args[0] as string), getAddress(SAFE), "newOwner == safe");
    });
});

// ─── setOperator ──────────────────────────────────────────────────────────────

describe("buildSetOperator", () => {
    test("encodes setOperator(smartAccount, true)", () => {
        const tx = buildSetOperator(PARAMS, getAddress(SMART_ACCOUNT), "Smart Account").transactions[0];
        assert.equal(getAddress(tx.to), getAddress(DELEGATION), "target == delegation");
        assert.ok(tx.data.toLowerCase().startsWith(toFunctionSelector("setOperator(address,bool)").toLowerCase()));
        const {functionName, args} = decodeFunctionData({abi: SET_OPERATOR_ABI, data: tx.data});
        assert.equal(functionName, "setOperator");
        assert.equal(getAddress(args[0] as string), getAddress(SMART_ACCOUNT));
        assert.equal(args[1], true, "enabled == true");
    });

    test("encodes setOperator(nodeIdentity, true)", () => {
        const tx = buildSetOperator(PARAMS, getAddress(NODE_IDENTITY), "node identity").transactions[0];
        const {args} = decodeFunctionData({abi: SET_OPERATOR_ABI, data: tx.data});
        assert.equal(getAddress(args[0] as string), getAddress(NODE_IDENTITY));
        assert.equal(args[1], true);
    });
});

// ─── rotateVaultKeeper ────────────────────────────────────────────────────────

describe("buildRotateVaultKeeper", () => {
    test("targets the vault and encodes setKeeper(smartAccount)", () => {
        const tx = buildRotateVaultKeeper(PARAMS).transactions[0];
        assert.equal(getAddress(tx.to), getAddress(VAULT), "target == vault");
        assert.ok(tx.data.toLowerCase().startsWith(toFunctionSelector("setKeeper(address)").toLowerCase()));
        const {functionName, args} = decodeFunctionData({abi: SET_KEEPER_ABI, data: tx.data});
        assert.equal(functionName, "setKeeper");
        assert.equal(getAddress(args[0] as string), getAddress(SMART_ACCOUNT), "newKeeper == smartAccount");
    });
});

// ─── buildAllSafeTxs ──────────────────────────────────────────────────────────

describe("buildAllSafeTxs", () => {
    test("returns all four batches keyed by output basename", () => {
        const all = buildAllSafeTxs(PARAMS);
        assert.deepEqual(Object.keys(all).sort(), [
            "01-transfer-ownership",
            "02-set-operator-smart-account",
            "03-set-operator-node-identity",
            "04-rotate-vault-keeper",
        ]);
        for (const batch of Object.values(all)) assertValidBatchShape(batch);
    });

    test("the two setOperator batches target distinct operators", () => {
        const all = buildAllSafeTxs(PARAMS);
        const op2 = decodeFunctionData({abi: SET_OPERATOR_ABI, data: all["02-set-operator-smart-account"].transactions[0].data}).args[0];
        const op3 = decodeFunctionData({abi: SET_OPERATOR_ABI, data: all["03-set-operator-node-identity"].transactions[0].data}).args[0];
        assert.equal(getAddress(op2 as string), getAddress(SMART_ACCOUNT));
        assert.equal(getAddress(op3 as string), getAddress(NODE_IDENTITY));
        assert.notEqual(getAddress(op2 as string), getAddress(op3 as string));
    });
});

// ─── address validation ───────────────────────────────────────────────────────

describe("address validation", () => {
    test("rejects a zero delegation address", () => {
        assert.throws(() => buildTransferOwnership({...PARAMS, delegationAddress: ZERO}), /must not be the zero address/);
    });

    test("rejects a malformed safe address", () => {
        assert.throws(() => buildTransferOwnership({...PARAMS, safeAddress: "0xdeadbeef"}), /20-byte/);
    });

    test("rejects a zero vault address for keeper rotation", () => {
        assert.throws(() => buildRotateVaultKeeper({...PARAMS, vaultAddress: ZERO}), /must not be the zero address/);
    });
});

// ─── writeAllSafeTxs ──────────────────────────────────────────────────────────

describe("writeAllSafeTxs", () => {
    test("writes four parseable .safe.json files to the out dir", () => {
        const dir = mkdtempSync(join(tmpdir(), "safe-tx-"));
        const paths = writeAllSafeTxs(PARAMS, dir);
        assert.equal(paths.length, 4);
        const expected = [
            "01-transfer-ownership.safe.json",
            "02-set-operator-smart-account.safe.json",
            "03-set-operator-node-identity.safe.json",
            "04-rotate-vault-keeper.safe.json",
        ];
        for (const name of expected) {
            const p = join(dir, name);
            assert.ok(existsSync(p), `${name} written`);
            const parsed = JSON.parse(readFileSync(p, "utf8"));
            assert.equal(parsed.transactions.length, 1);
            assert.equal(parsed.chainId, String(BASE_CHAIN_ID));
        }
    });
});
