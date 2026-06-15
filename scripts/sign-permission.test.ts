/**
 * sign-permission.test.ts — unit tests for the SIGNED permission-context path
 * (sign-permission.ts). node:test, fully OFFLINE.
 *
 * What we prove (with a THROWAWAY generated key, never a real one):
 *   (a) signing a delegation as the Hybrid DeleGator Smart Account yields a
 *       non-empty (65-byte ECDSA) signature;
 *   (b) the ABI-encoded permission context round-trips through
 *       decodePermissionContext() back to the SAME scope — delegate, delegator,
 *       target, selectors, expiry caveats AND the signature survive intact;
 *   (c) the verify-grants scope assertions still hold for the signed delegation's
 *       caveats (AllowedTargets == the one target, AllowedMethods == exactly the
 *       expected selectors recomputed via toFunctionSelector, TimestampEnforcer
 *       after==0 / before==now+expiry, exactly 4 caveats).
 *
 * No mocking. We exercise the REAL kit signing path used by sign-permission.ts:
 * toMetaMaskSmartAccount({address, signer:{account}}) → account.signDelegation().
 * That path needs NO chain — constructing the account from an explicit `address`
 * makes no RPC call, and signDelegation signs the EIP-712 locally via the viem
 * account. We still hand it a viem PublicClient (the kit requires client.chain),
 * but point it at an UNREACHABLE transport to guarantee no network is touched.
 *
 * The SA "address" is derived from the throwaway key's own EOA address — for a
 * Hybrid DeleGator the EIP-712 domain is the DelegationManager (not the SA), so
 * the exact SA address is irrelevant to producing a valid signature here.
 *
 * Run:  node --test --import tsx/esm sign-permission.test.ts
 */

import {test, describe} from "node:test";
import assert from "node:assert/strict";
import {createPublicClient, http, toFunctionSelector} from "viem";
import {privateKeyToAccount, generatePrivateKey} from "viem/accounts";
import {base} from "viem/chains";
import {toMetaMaskSmartAccount, Implementation, type Delegation} from "@metamask/smart-accounts-kit";
import {
    createKeeperDelegation,
    createSellerDelegation,
    encodePermissionContext,
    decodePermissionContext,
    getSmartAccountEnvironment,
    KEEPER_SELECTORS,
    SELLER_SELECTORS,
    BASE_CHAIN_ID,
    type Hex,
} from "./lib/smart-account.js";

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const SMART_ACCOUNT = "0x1111111111111111111111111111111111111111";
const SESSION_KEY = "0x2222222222222222222222222222222222222222";
const VAULT = "0xa5A9E6D38Ff4b20e99f80039eD637EE1CC521cd2";
const SELLER = "0x1da1b8cA738635bB489b04A7395ec9859Ea6D31B";

const NOW = 1_700_000_000; // fixed unix seconds → deterministic timestamp caveat
const EXPIRY = 30 * 24 * 60 * 60;

const env = getSmartAccountEnvironment(BASE_CHAIN_ID);

/**
 * Sign a delegation as the Smart Account via the SAME kit path sign-permission.ts
 * uses. Offline: unreachable RPC + local EIP-712 signing. Returns the signed
 * delegation (the throwaway SA address is incidental — see file header).
 */
async function signWithThrowawayKey(delegation: Delegation): Promise<Delegation> {
    const privateKey = generatePrivateKey(); // THROWAWAY — never a real operator key
    const account = privateKeyToAccount(privateKey);
    // 127.0.0.1:1 is unreachable on purpose: address-only construction makes no
    // RPC call and signDelegation signs locally, so the network is never touched.
    const client = createPublicClient({chain: base, transport: http("http://127.0.0.1:1")});
    const smartAccount = await toMetaMaskSmartAccount({
        client,
        implementation: Implementation.Hybrid,
        address: account.address,
        signer: {account},
        environment: env,
    });
    const signature = (await smartAccount.signDelegation({delegation, chainId: BASE_CHAIN_ID})) as Hex;
    return {...delegation, signature};
}

function caveatFor(caveats: readonly {enforcer: string; terms: string}[], enforcer: string) {
    return caveats.find((c) => c.enforcer.toLowerCase() === enforcer.toLowerCase());
}

// ─── (a) signing produces a non-empty signature ────────────────────────────────

describe("signAsSmartAccount (kit toMetaMaskSmartAccount + signDelegation)", () => {
    test("keeper delegation gets a non-empty 65-byte ECDSA signature, offline", async () => {
        const d = createKeeperDelegation({from: SMART_ACCOUNT, to: SESSION_KEY, vaultAddress: VAULT, expirySeconds: EXPIRY, nowSeconds: NOW});
        assert.equal(d.signature, "0x", "unsigned before signing");
        const signed = await signWithThrowawayKey(d);
        assert.notEqual(signed.signature, "0x", "signature is filled");
        assert.match(signed.signature, /^0x[0-9a-fA-F]+$/);
        assert.equal((signed.signature.length - 2) / 2, 65, "ECDSA sig is 65 bytes (r,s,v)");
    });

    test("seller delegation gets a non-empty signature, offline", async () => {
        const d = createSellerDelegation({from: SMART_ACCOUNT, to: SESSION_KEY, cacheSellerDelegationAddress: SELLER, expirySeconds: EXPIRY, nowSeconds: NOW});
        const signed = await signWithThrowawayKey(d);
        assert.notEqual(signed.signature, "0x");
        assert.equal((signed.signature.length - 2) / 2, 65);
    });
});

// ─── (b) encoded context round-trips to the same scope ─────────────────────────

describe("encodePermissionContext round-trip (signed delegation)", () => {
    test("keeper context decodes back to identical scope + signature", async () => {
        const d = createKeeperDelegation({from: SMART_ACCOUNT, to: SESSION_KEY, vaultAddress: VAULT, expirySeconds: EXPIRY, nowSeconds: NOW});
        const signed = await signWithThrowawayKey(d);

        const context = encodePermissionContext(signed);
        assert.match(context, /^0x[0-9a-fA-F]+$/);

        const [decoded] = decodePermissionContext(context);
        assert.equal(decoded.delegate.toLowerCase(), signed.delegate.toLowerCase(), "delegate survives");
        assert.equal(decoded.delegator.toLowerCase(), signed.delegator.toLowerCase(), "delegator survives");
        assert.equal(decoded.authority, signed.authority, "authority (ROOT) survives");
        assert.equal(decoded.signature, signed.signature, "signature survives the round-trip");
        assert.equal(decoded.caveats.length, signed.caveats.length, "caveat count survives");
        assert.deepEqual(
            decoded.caveats.map((c) => c.enforcer.toLowerCase()),
            signed.caveats.map((c) => c.enforcer.toLowerCase()),
            "caveat enforcers survive in order",
        );
        assert.deepEqual(
            decoded.caveats.map((c) => c.terms.toLowerCase()),
            signed.caveats.map((c) => c.terms.toLowerCase()),
            "caveat terms (target/methods/timestamp) survive byte-for-byte",
        );
    });

    test("seller context decodes back to identical scope + signature", async () => {
        const d = createSellerDelegation({from: SMART_ACCOUNT, to: SESSION_KEY, cacheSellerDelegationAddress: SELLER, expirySeconds: EXPIRY, nowSeconds: NOW});
        const signed = await signWithThrowawayKey(d);

        const [decoded] = decodePermissionContext(encodePermissionContext(signed));
        assert.equal(decoded.signature, signed.signature);
        assert.deepEqual(
            decoded.caveats.map((c) => c.terms.toLowerCase()),
            signed.caveats.map((c) => c.terms.toLowerCase()),
        );
    });
});

// ─── (c) verify-grants scope assertions hold for the SIGNED delegation ─────────
//
// Mirror the exact checks verify-grants.ts makes against the caveats, but applied
// to the decoded SIGNED delegation (proving signing doesn't perturb the scope).

describe("verify-grants scope assertions hold post-signing", () => {
    async function decodedSignedKeeper() {
        const d = createKeeperDelegation({from: SMART_ACCOUNT, to: SESSION_KEY, vaultAddress: VAULT, expirySeconds: EXPIRY, nowSeconds: NOW});
        const signed = await signWithThrowawayKey(d);
        return decodePermissionContext(encodePermissionContext(signed))[0];
    }

    async function decodedSignedSeller() {
        const d = createSellerDelegation({from: SMART_ACCOUNT, to: SESSION_KEY, cacheSellerDelegationAddress: SELLER, expirySeconds: EXPIRY, nowSeconds: NOW});
        const signed = await signWithThrowawayKey(d);
        return decodePermissionContext(encodePermissionContext(signed))[0];
    }

    test("keeper: AllowedTargets == vault, AllowedMethods == harvest selector", async () => {
        const d = await decodedSignedKeeper();
        const targets = caveatFor(d.caveats, env.caveatEnforcers.AllowedTargetsEnforcer);
        assert.ok(targets, "has AllowedTargets caveat");
        assert.ok(targets!.terms.toLowerCase().includes(VAULT.slice(2).toLowerCase()), "target == vault");

        const methods = caveatFor(d.caveats, env.caveatEnforcers.AllowedMethodsEnforcer);
        const wantPacked = ("0x" + KEEPER_SELECTORS.map((s) => toFunctionSelector(s).slice(2)).join("")).toLowerCase();
        assert.equal(methods!.terms.toLowerCase(), wantPacked, "methods == exactly harvest(uint256)");
    });

    test("keeper: TimestampEnforcer after==0, before==now+expiry; exactly 4 caveats", async () => {
        const d = await decodedSignedKeeper();
        const ts = caveatFor(d.caveats, env.caveatEnforcers.TimestampEnforcer);
        assert.ok(ts, "has TimestampEnforcer caveat");
        // terms = abi.encodePacked(uint128 after, uint128 before)
        const hex = ts!.terms.slice(2).padStart(64, "0");
        const after = BigInt("0x" + hex.slice(0, 32));
        const before = BigInt("0x" + hex.slice(32, 64));
        assert.equal(after, 0n, "afterThreshold == 0 (valid immediately)");
        assert.equal(before, BigInt(NOW + EXPIRY), "beforeThreshold == now + expiry");
        assert.equal(d.caveats.length, 4, "function-call scope emits exactly 4 caveats");
    });

    test("seller: AllowedMethods == exactly the 4 lifecycle selectors", async () => {
        const d = await decodedSignedSeller();
        const methods = caveatFor(d.caveats, env.caveatEnforcers.AllowedMethodsEnforcer);
        assert.ok(methods, "has AllowedMethods caveat");
        const terms = methods!.terms.toLowerCase();

        const want = SELLER_SELECTORS.map((s) => toFunctionSelector(s).slice(2).toLowerCase());
        for (const sel of want) assert.ok(terms.includes(sel), `terms include selector ${sel}`);
        // exactly 4 selectors, 4 bytes each → 16 bytes of terms.
        assert.equal((terms.length - 2) / 2, want.length * 4, "exactly 4 selectors packed");

        const targets = caveatFor(d.caveats, env.caveatEnforcers.AllowedTargetsEnforcer);
        assert.ok(targets!.terms.toLowerCase().includes(SELLER.slice(2).toLowerCase()), "target == seller façade");
    });
});
