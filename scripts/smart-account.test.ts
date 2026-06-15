/**
 * smart-account.test.ts — unit tests for the MetaMask Smart Account keeper
 * helpers (lib/smart-account.ts). node:test, no chain, no env vars.
 *
 * The helpers are pure: createKeeperDelegation / createSellerDelegation build
 * delegation objects from the (network-free) getSmartAccountsEnvironment lookup,
 * and encodeForSafeTransactionBuilder / decodePermissionContext are pure codec
 * paths. So we exercise them directly rather than mocking a chain — there is no
 * chain call to mock. A fixed `nowSeconds` keeps timestamp caveats deterministic.
 *
 * Run:  node --test --import tsx/esm smart-account.test.ts
 */

import {test, describe} from "node:test";
import assert from "node:assert/strict";
import {toFunctionSelector} from "viem";
import {
    createKeeperDelegation,
    createSellerDelegation,
    createKeeperFeeDelegation,
    createSellerFeeDelegation,
    encodeForSafeTransactionBuilder,
    encodePermissionContext,
    decodePermissionContext,
    getSmartAccountEnvironment,
    toRelayerJson,
    KEEPER_SELECTORS,
    SELLER_SELECTORS,
    KEEPER_FEE_SELECTORS,
    SELLER_FEE_SELECTORS,
    USDC_BASE,
    MAX_EXPIRY_SECONDS,
    BASE_CHAIN_ID,
} from "./lib/smart-account.js";

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const SMART_ACCOUNT = "0x1111111111111111111111111111111111111111";
const SESSION_KEY = "0x2222222222222222222222222222222222222222";
const VAULT = "0xa5A9E6D38Ff4b20e99f80039eD637EE1CC521cd2";
const SELLER = "0x3333333333333333333333333333333333333333";
const SAFE = "0x4444444444444444444444444444444444444444";
const ZERO = "0x0000000000000000000000000000000000000000";

const NOW = 1_700_000_000; // fixed unix seconds for deterministic timestamp caveats
const THIRTY_DAYS = 30 * 24 * 60 * 60;

const env = getSmartAccountEnvironment(BASE_CHAIN_ID);

/** Find the caveat enforced by a given enforcer address (case-insensitive). */
function caveatFor(caveats: {enforcer: string; terms: string}[], enforcer: string) {
    return caveats.find((c) => c.enforcer.toLowerCase() === enforcer.toLowerCase());
}

// ─── createKeeperDelegation ─────────────────────────────────────────────────────

describe("createKeeperDelegation", () => {
    test("returns a delegation with the right from/to/scope shape", () => {
        const d = createKeeperDelegation({
            from: SMART_ACCOUNT,
            to: SESSION_KEY,
            vaultAddress: VAULT,
            nowSeconds: NOW,
        });
        // MetaMask names the delegator `delegator` and the session key `delegate`.
        assert.equal(d.delegator.toLowerCase(), SMART_ACCOUNT.toLowerCase());
        assert.equal(d.delegate.toLowerCase(), SESSION_KEY.toLowerCase());
        assert.equal(d.signature, "0x", "unsigned until the Safe signs it");

        // Target-locked to the vault.
        const targets = caveatFor(d.caveats, env.caveatEnforcers.AllowedTargetsEnforcer);
        assert.ok(targets, "has an AllowedTargets caveat");
        assert.ok(
            targets!.terms.toLowerCase().includes(VAULT.slice(2).toLowerCase()),
            "target caveat locks to the vault address",
        );

        // Method-locked to harvest(uint256).
        const methods = caveatFor(d.caveats, env.caveatEnforcers.AllowedMethodsEnforcer);
        assert.ok(methods, "has an AllowedMethods caveat");
        const harvestSel = toFunctionSelector("harvest(uint256)").slice(2);
        assert.ok(methods!.terms.toLowerCase().includes(harvestSel.toLowerCase()), "method caveat locks to harvest selector");
    });

    test("applies a TimestampEnforcer with beforeThreshold = now + expiry", () => {
        const expiry = 7 * 24 * 60 * 60;
        const d = createKeeperDelegation({
            from: SMART_ACCOUNT,
            to: SESSION_KEY,
            vaultAddress: VAULT,
            expirySeconds: expiry,
            nowSeconds: NOW,
        });
        const ts = caveatFor(d.caveats, env.caveatEnforcers.TimestampEnforcer);
        assert.ok(ts, "has a TimestampEnforcer caveat");
        // TimestampEnforcer terms = abi.encodePacked(uint128 after, uint128 before).
        // beforeThreshold is the low 16 bytes. Assert the expiry is encoded.
        const expectedBefore = (NOW + expiry).toString(16);
        assert.ok(ts!.terms.toLowerCase().includes(expectedBefore), "timestamp caveat encodes the expiry");
    });

    test("defaults to a 30-day expiry when none is given", () => {
        const d = createKeeperDelegation({from: SMART_ACCOUNT, to: SESSION_KEY, vaultAddress: VAULT, nowSeconds: NOW});
        const ts = caveatFor(d.caveats, env.caveatEnforcers.TimestampEnforcer);
        const expectedBefore = (NOW + MAX_EXPIRY_SECONDS).toString(16);
        assert.ok(ts!.terms.toLowerCase().includes(expectedBefore));
        assert.equal(MAX_EXPIRY_SECONDS, THIRTY_DAYS);
    });

    test("rejects a zero `from` (Smart Account) address", () => {
        assert.throws(
            () => createKeeperDelegation({from: ZERO, to: SESSION_KEY, vaultAddress: VAULT, nowSeconds: NOW}),
            /must not be the zero address/,
        );
    });

    test("rejects a zero `to` (session key) address", () => {
        assert.throws(
            () => createKeeperDelegation({from: SMART_ACCOUNT, to: ZERO, vaultAddress: VAULT, nowSeconds: NOW}),
            /must not be the zero address/,
        );
    });

    test("rejects a malformed vault address", () => {
        assert.throws(
            () => createKeeperDelegation({from: SMART_ACCOUNT, to: SESSION_KEY, vaultAddress: "0xdeadbeef", nowSeconds: NOW}),
            /20-byte address/,
        );
    });

    test("rejects an expiry of 0", () => {
        assert.throws(
            () => createKeeperDelegation({from: SMART_ACCOUNT, to: SESSION_KEY, vaultAddress: VAULT, expirySeconds: 0, nowSeconds: NOW}),
            /must be > 0/,
        );
    });

    test("rejects a negative (past) expiry", () => {
        assert.throws(
            () => createKeeperDelegation({from: SMART_ACCOUNT, to: SESSION_KEY, vaultAddress: VAULT, expirySeconds: -1, nowSeconds: NOW}),
            /must be > 0/,
        );
    });

    test("rejects an expiry longer than 30 days", () => {
        assert.throws(
            () =>
                createKeeperDelegation({
                    from: SMART_ACCOUNT,
                    to: SESSION_KEY,
                    vaultAddress: VAULT,
                    expirySeconds: MAX_EXPIRY_SECONDS + 1,
                    nowSeconds: NOW,
                }),
            /must be <=/,
        );
    });
});

// ─── createSellerDelegation ─────────────────────────────────────────────────────

describe("createSellerDelegation", () => {
    test("matches the 4 seller-lifecycle selectors exactly", () => {
        const d = createSellerDelegation({
            from: SMART_ACCOUNT,
            to: SESSION_KEY,
            cacheSellerDelegationAddress: SELLER,
            nowSeconds: NOW,
        });
        const methods = caveatFor(d.caveats, env.caveatEnforcers.AllowedMethodsEnforcer);
        assert.ok(methods, "has an AllowedMethods caveat");

        const terms = methods!.terms.toLowerCase();
        const expectedSelectors = SELLER_SELECTORS.map((s) => toFunctionSelector(s).slice(2).toLowerCase());

        // Every seller selector must be present...
        for (const sel of expectedSelectors) {
            assert.ok(terms.includes(sel), `terms must include selector ${sel}`);
        }
        // ...and exactly four selectors (4 bytes each = 8 hex chars) are encoded.
        const termsBytes = (terms.length - 2) / 2;
        assert.equal(termsBytes, expectedSelectors.length * 4, "exactly 4 selectors, 4 bytes each");
    });

    test("is target-locked to the CacheSellerDelegation address", () => {
        const d = createSellerDelegation({
            from: SMART_ACCOUNT,
            to: SESSION_KEY,
            cacheSellerDelegationAddress: SELLER,
            nowSeconds: NOW,
        });
        const targets = caveatFor(d.caveats, env.caveatEnforcers.AllowedTargetsEnforcer);
        assert.ok(targets!.terms.toLowerCase().includes(SELLER.slice(2).toLowerCase()));
    });

    test("rejects a zero seller address", () => {
        assert.throws(
            () => createSellerDelegation({from: SMART_ACCOUNT, to: SESSION_KEY, cacheSellerDelegationAddress: ZERO, nowSeconds: NOW}),
            /must not be the zero address/,
        );
    });
});

// ─── createKeeperFeeDelegation (combined harvest + relayer-fee) ────────────────────

describe("createKeeperFeeDelegation", () => {
    test("scopes to BOTH targets {vault, USDC} and BOTH selectors {harvest, transfer}", () => {
        const d = createKeeperFeeDelegation({
            from: SMART_ACCOUNT,
            to: SESSION_KEY,
            vaultAddress: VAULT,
            nowSeconds: NOW,
        });
        assert.equal(d.delegator.toLowerCase(), SMART_ACCOUNT.toLowerCase());
        assert.equal(d.delegate.toLowerCase(), SESSION_KEY.toLowerCase());
        assert.equal(d.signature, "0x", "unsigned until the SA signs it");

        // Both targets present in the AllowedTargets caveat.
        const targets = caveatFor(d.caveats, env.caveatEnforcers.AllowedTargetsEnforcer);
        assert.ok(targets, "has an AllowedTargets caveat");
        assert.ok(targets!.terms.toLowerCase().includes(VAULT.slice(2).toLowerCase()), "targets include the vault");
        assert.ok(targets!.terms.toLowerCase().includes(USDC_BASE.slice(2).toLowerCase()), "targets include USDC");

        // Both selectors present in the AllowedMethods caveat (harvest + transfer, 4 bytes each).
        const methods = caveatFor(d.caveats, env.caveatEnforcers.AllowedMethodsEnforcer);
        assert.ok(methods, "has an AllowedMethods caveat");
        const terms = methods!.terms.toLowerCase();
        for (const sel of KEEPER_FEE_SELECTORS.map((s) => toFunctionSelector(s).slice(2).toLowerCase())) {
            assert.ok(terms.includes(sel), `methods include selector ${sel}`);
        }
        assert.equal((terms.length - 2) / 2, KEEPER_FEE_SELECTORS.length * 4, "exactly 2 selectors, 4 bytes each");
    });

    test("rejects a malformed USDC address", () => {
        assert.throws(
            () => createKeeperFeeDelegation({from: SMART_ACCOUNT, to: SESSION_KEY, vaultAddress: VAULT, usdcAddress: "0xbeef", nowSeconds: NOW}),
            /20-byte address/,
        );
    });
});

// ─── createSellerFeeDelegation (combined seller + relayer-fee) ──────────────────────

describe("createSellerFeeDelegation", () => {
    test("scopes to {seller, USDC} and the seller selectors plus transfer", () => {
        const d = createSellerFeeDelegation({
            from: SMART_ACCOUNT,
            to: SESSION_KEY,
            cacheSellerDelegationAddress: SELLER,
            nowSeconds: NOW,
        });
        const targets = caveatFor(d.caveats, env.caveatEnforcers.AllowedTargetsEnforcer);
        assert.ok(targets!.terms.toLowerCase().includes(SELLER.slice(2).toLowerCase()), "targets include the seller");
        assert.ok(targets!.terms.toLowerCase().includes(USDC_BASE.slice(2).toLowerCase()), "targets include USDC");

        const methods = caveatFor(d.caveats, env.caveatEnforcers.AllowedMethodsEnforcer);
        const terms = methods!.terms.toLowerCase();
        for (const sel of SELLER_FEE_SELECTORS.map((s) => toFunctionSelector(s).slice(2).toLowerCase())) {
            assert.ok(terms.includes(sel), `methods include selector ${sel}`);
        }
        assert.equal((terms.length - 2) / 2, SELLER_FEE_SELECTORS.length * 4, "5 selectors (4 seller + transfer)");
    });
});

// ─── toRelayerJson (re-exported from lib/oneshot) ──────────────────────────────────

describe("toRelayerJson (re-export)", () => {
    test("serializes a signed delegation's bigint salt to 0x-hex, leaving hex strings intact", () => {
        const d = createKeeperFeeDelegation({from: SMART_ACCOUNT, to: SESSION_KEY, vaultAddress: VAULT, nowSeconds: NOW});
        // The kit returns salt as a hex string already; force a bigint to prove conversion.
        const signed = {...d, salt: 255n as unknown as typeof d.salt, signature: "0xabcdef" as `0x${string}`};
        const wire = toRelayerJson(signed) as Record<string, unknown>;
        assert.equal(wire.salt, "0xff");
        assert.equal(wire.signature, "0xabcdef");
        assert.equal((wire.delegate as string).toLowerCase(), SESSION_KEY.toLowerCase());
        // caveats round-trip as an array of objects.
        assert.ok(Array.isArray(wire.caveats));
    });
});

// ─── encodeForSafeTransactionBuilder ────────────────────────────────────────────

describe("encodeForSafeTransactionBuilder", () => {
    test("produces parseable JSON targeting the DelegationManager with non-empty calldata", () => {
        const d = createKeeperDelegation({from: SMART_ACCOUNT, to: SESSION_KEY, vaultAddress: VAULT, nowSeconds: NOW});
        const json = encodeForSafeTransactionBuilder({delegation: d, safeAddress: SAFE});

        // Round-trips through JSON (it is plain data).
        const reparsed = JSON.parse(JSON.stringify(json));
        assert.equal(reparsed.transactions.length, 1);

        const tx = reparsed.transactions[0];
        assert.equal(tx.to.toLowerCase(), env.DelegationManager.toLowerCase(), "calls the DelegationManager");
        assert.equal(tx.value, "0");
        assert.match(tx.data, /^0x[0-9a-fA-F]+$/, "calldata is hex");
        assert.ok(tx.data.length > 10, "calldata is non-trivial (selector + args)");
        assert.equal(reparsed.chainId, String(BASE_CHAIN_ID));
    });

    test("honours a DelegationManager override", () => {
        const d = createKeeperDelegation({from: SMART_ACCOUNT, to: SESSION_KEY, vaultAddress: VAULT, nowSeconds: NOW});
        const override = "0x5555555555555555555555555555555555555555";
        const json = encodeForSafeTransactionBuilder({delegation: d, safeAddress: SAFE, delegationManager: override});
        assert.equal(json.transactions[0].to.toLowerCase(), override.toLowerCase());
    });

    test("rejects a zero Safe address", () => {
        const d = createKeeperDelegation({from: SMART_ACCOUNT, to: SESSION_KEY, vaultAddress: VAULT, nowSeconds: NOW});
        assert.throws(() => encodeForSafeTransactionBuilder({delegation: d, safeAddress: ZERO}), /must not be the zero address/);
    });
});

// ─── decodePermissionContext ─────────────────────────────────────────────────────

describe("decodePermissionContext", () => {
    test("round-trips a known-good context", () => {
        const d = createKeeperDelegation({from: SMART_ACCOUNT, to: SESSION_KEY, vaultAddress: VAULT, nowSeconds: NOW});
        const context = encodePermissionContext(d);
        assert.match(context, /^0x[0-9a-fA-F]+$/);

        const [decoded] = decodePermissionContext(context);
        assert.equal(decoded.delegate.toLowerCase(), d.delegate.toLowerCase());
        assert.equal(decoded.delegator.toLowerCase(), d.delegator.toLowerCase());
        assert.equal(decoded.authority, d.authority);
        assert.equal(decoded.caveats.length, d.caveats.length);
        // Caveat enforcers survive the round-trip.
        assert.deepEqual(
            decoded.caveats.map((c) => c.enforcer.toLowerCase()),
            d.caveats.map((c) => c.enforcer.toLowerCase()),
        );
    });
});

// ─── environment + constants sanity ──────────────────────────────────────────────

describe("getSmartAccountEnvironment", () => {
    test("resolves the Base mainnet DelegationManager and enforcers", () => {
        assert.match(env.DelegationManager, /^0x[0-9a-fA-F]{40}$/);
        assert.match(env.caveatEnforcers.TimestampEnforcer, /^0x[0-9a-fA-F]{40}$/);
        assert.match(env.caveatEnforcers.AllowedTargetsEnforcer, /^0x[0-9a-fA-F]{40}$/);
        assert.match(env.caveatEnforcers.AllowedMethodsEnforcer, /^0x[0-9a-fA-F]{40}$/);
    });

    test("selector constants match the canonical function signatures", () => {
        assert.deepEqual([...KEEPER_SELECTORS], ["harvest(uint256)"]);
        assert.deepEqual(
            [...SELLER_SELECTORS],
            [
                "reserve(address,bytes32,uint128,uint256,bytes)",
                "topUp(bytes32,uint128,bytes,bytes,uint128,uint256,bytes)",
                "settle(bytes32,uint128,bytes,bytes)",
                "close(bytes32,uint128,bytes,bytes)",
            ],
        );
    });
});
