/**
 * verify-grants.ts — offline sanity-checker for the ERC-7715 grant JSONs.
 *
 * Decodes scripts/out/{keeper,seller}-permission-grant.safe.json (the Safe
 * Transaction Builder files produced by grant-keeper-permission.ts and
 * grant-seller-permission.ts) and asserts every security-relevant field
 * against the deployed addresses:
 *
 *   - tx.to            == DelegationManager (from getSmartAccountsEnvironment(8453))
 *   - decoded call     == delegate(Delegation)
 *   - delegator        == Smart Account, authority == ROOT, signature == 0x (unsigned)
 *   - AllowedTargetsEnforcer terms == the one allowed target (vault / seller façade)
 *   - AllowedMethodsEnforcer terms == exactly the allowed selectors, recomputed
 *     via viem toFunctionSelector from the canonical signatures
 *   - TimestampEnforcer terms: afterThreshold == 0, beforeThreshold within 30 days
 *   - delegate         == SESSION_KEY_ADDRESS; FAILS (exit 2) while it is the
 *     0x…dead placeholder so a placeholder grant can never pass CI / pre-signing review
 *
 * Entirely offline: no RPC, no env required (same defaults as the grant
 * scripts; override via the same env vars). Run AFTER regenerating grants:
 *
 *   npm run grant-keeper-permission && npm run grant-seller-permission
 *   npx tsx verify-grants.ts            # or: npm run verify-grants
 */

import {readFileSync} from "node:fs";
import {dirname, join} from "node:path";
import {fileURLToPath} from "node:url";
import {decodeFunctionData, toFunctionSelector, type Hex} from "viem";
import {getSmartAccountEnvironment, KEEPER_SELECTORS, SELLER_SELECTORS, BASE_CHAIN_ID} from "./lib/smart-account.js";

const PLACEHOLDER = "0x000000000000000000000000000000000000dead";
const ROOT_AUTHORITY = "0x" + "f".repeat(64);

// Deployed defaults — keep in lockstep with grant-keeper-permission.ts /
// grant-seller-permission.ts (provenance documented there).
const DEFAULT_SAFE = "0xC3E9EF0fE9C7FEfb20e8847eB280f5457Fa3aaE2";
const DEFAULT_SMART_ACCOUNT = "0x12f66323B50F10f51b1D69E1B9FcF1E6668d109A";
const DEFAULT_VAULT = "0xa5A9E6D38Ff4b20e99f80039eD637EE1CC521cd2";
const DEFAULT_SELLER_DELEGATION = "0x1da1b8cA738635bB489b04A7395ec9859Ea6D31B";

function envAddr(name: string, fallback: string): string {
    const v = process.env[name];
    return v && /^0x[0-9a-fA-F]{40}$/.test(v) ? v : fallback;
}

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

const DELEGATE_ABI = [
    {
        type: "function",
        name: "delegate",
        stateMutability: "nonpayable",
        inputs: [{name: "delegation", type: "tuple", components: DELEGATION_COMPONENTS}],
        outputs: [],
    },
] as const;

type DecodedDelegation = {
    delegate: Hex;
    delegator: Hex;
    authority: Hex;
    caveats: readonly {enforcer: Hex; terms: Hex; args: Hex}[];
    salt: bigint;
    signature: Hex;
};

let failures = 0;
let placeholderDelegate = false;

function check(label: string, ok: boolean, detail: string) {
    if (ok) {
        console.log(`    ✓ ${label}: ${detail}`);
    } else {
        failures += 1;
        console.error(`    ✗ ${label}: ${detail}`);
    }
}

function eq(a: string, b: string): boolean {
    return a.toLowerCase() === b.toLowerCase();
}

function verifyGrant(opts: {
    file: string;
    name: string;
    expectedTarget: string;
    expectedSelectors: readonly string[];
}) {
    const here = dirname(fileURLToPath(import.meta.url));
    const path = join(here, "out", opts.file);
    const env = getSmartAccountEnvironment(BASE_CHAIN_ID);
    const enforcers = env.caveatEnforcers as Record<string, Hex>;
    const enforcerName = new Map(Object.entries(enforcers).map(([n, a]) => [a.toLowerCase(), n]));

    const smartAccount = envAddr("SMART_ACCOUNT_ADDRESS", DEFAULT_SMART_ACCOUNT);
    const sessionKey = envAddr("SESSION_KEY_ADDRESS", PLACEHOLDER);

    console.log(`\n  ── ${opts.name} (${path})`);

    let json: {chainId: string; transactions: Array<{to: Hex; value: string; data: Hex}>};
    try {
        json = JSON.parse(readFileSync(path, "utf8"));
    } catch (e) {
        check("file", false, `cannot read/parse: ${(e as Error).message}`);
        return;
    }

    check("chainId", json.chainId === String(BASE_CHAIN_ID), `${json.chainId} (want ${BASE_CHAIN_ID})`);
    check("tx count", json.transactions.length === 1, `${json.transactions.length} (want 1)`);
    const tx = json.transactions[0];
    check("tx.to == DelegationManager", eq(tx.to, env.DelegationManager), `${tx.to} (env: ${env.DelegationManager})`);
    check("tx.value", tx.value === "0", tx.value);

    let d: DecodedDelegation;
    try {
        const decoded = decodeFunctionData({abi: DELEGATE_ABI, data: tx.data});
        check("decoded function", decoded.functionName === "delegate", decoded.functionName);
        d = decoded.args[0] as DecodedDelegation;
    } catch (e) {
        check("calldata decodes as delegate(Delegation)", false, (e as Error).message);
        return;
    }

    check("delegator == Smart Account", eq(d.delegator, smartAccount), `${d.delegator} (want ${smartAccount})`);
    check("authority == ROOT", eq(d.authority, ROOT_AUTHORITY), d.authority);
    check("signature == 0x (unsigned until the Safe signs)", d.signature === "0x", d.signature);

    if (eq(d.delegate, PLACEHOLDER)) {
        placeholderDelegate = true;
        failures += 1;
        console.error(
            `    ✗ delegate (session key) is the 0x…dead PLACEHOLDER — set SESSION_KEY_ADDRESS to the real 1Shot relayer EOA, regenerate, re-verify. DO NOT SIGN.`,
        );
    } else {
        check("delegate == session key", eq(d.delegate, sessionKey), `${d.delegate} (want ${sessionKey})`);
    }

    // ── caveats ──
    const byName = new Map<string, {enforcer: Hex; terms: Hex; args: Hex}>();
    for (const c of d.caveats) {
        const name = enforcerName.get(c.enforcer.toLowerCase());
        check(`caveat enforcer recognised`, Boolean(name), `${c.enforcer} → ${name ?? "UNKNOWN enforcer"}`);
        if (name) byName.set(name, c);
    }

    const targets = byName.get("AllowedTargetsEnforcer");
    check(
        "AllowedTargets == single expected target",
        Boolean(targets) && eq(targets!.terms, opts.expectedTarget),
        `${targets?.terms ?? "missing"} (want ${opts.expectedTarget.toLowerCase()})`,
    );

    const methods = byName.get("AllowedMethodsEnforcer");
    const wantSelectors = opts.expectedSelectors.map((s) => toFunctionSelector(s));
    const wantPacked = ("0x" + wantSelectors.map((s) => s.slice(2)).join("")).toLowerCase();
    check(
        `AllowedMethods == [${wantSelectors.join(", ")}]`,
        Boolean(methods) && eq(methods!.terms, wantPacked),
        `${methods?.terms ?? "missing"}`,
    );

    const ts = byName.get("TimestampEnforcer");
    if (!ts) {
        check("TimestampEnforcer present", false, "missing");
    } else {
        // terms = abi.encodePacked(uint128 afterThreshold, uint128 beforeThreshold)
        const hex = ts.terms.slice(2).padStart(64, "0");
        const after = BigInt("0x" + hex.slice(0, 32));
        const before = BigInt("0x" + hex.slice(32, 64));
        const now = BigInt(Math.floor(Date.now() / 1000));
        const maxAhead = now + BigInt(30 * 24 * 60 * 60) + 600n; // 30d + 10min generation slack
        check("timestamp afterThreshold == 0", after === 0n, String(after));
        check(
            "timestamp beforeThreshold within 30 days",
            before > now && before <= maxAhead,
            `${before} (${new Date(Number(before) * 1000).toISOString()})`,
        );
    }

    check("no extra unexpected caveats", d.caveats.length === 4, `${d.caveats.length} caveats (function-call scope emits 4)`);
}

function main() {
    console.log("─".repeat(72));
    console.log("  cache. ERC-7715 grant verifier — offline decode of scripts/out/*.safe.json");
    console.log("─".repeat(72));

    verifyGrant({
        file: "keeper-permission-grant.safe.json",
        name: "KEEPER grant — vault.harvest(uint256)",
        expectedTarget: envAddr("VAULT_ADDRESS", DEFAULT_VAULT),
        expectedSelectors: KEEPER_SELECTORS,
    });

    verifyGrant({
        file: "seller-permission-grant.safe.json",
        name: "SELLER-OPERATOR grant — CacheSellerDelegation lifecycle",
        expectedTarget: envAddr("CACHE_SELLER_DELEGATION_ADDRESS", DEFAULT_SELLER_DELEGATION),
        expectedSelectors: SELLER_SELECTORS,
    });

    console.log("");
    if (failures > 0) {
        console.error(`  ${failures} check(s) FAILED${placeholderDelegate ? " (session-key placeholder present — expected until 1Shot signup)" : ""}.`);
        process.exit(placeholderDelegate && failures === 2 ? 2 : 1);
    }
    console.log("  All checks passed — grants are scope-correct and ready for Safe review.");
    console.log("─".repeat(72));
}

main();
