/**
 * oneshot.test.ts — unit tests for the 1Shot relayer client (lib/oneshot.ts),
 * the webhook receiver (webhook-oneshot.ts), and relay-harvest path selection.
 *
 * The HTTP layer is mocked via an injected `fetchImpl` — no network is touched
 * and no real 1Shot key is needed (the PUBLIC relayer needs none anyway). The
 * shapes asserted here are the VALIDATED public-relayer schema: NAMED-OBJECT
 * params, permissionContext = [signed delegation object], executions =
 * [{target,value,data}], numeric status codes, taskId. node:test, no extra deps.
 *
 * Run:  node --test --import tsx/esm oneshot.test.ts
 * (wired into package.json scripts.test alongside the other suites)
 */

import {test, describe, afterEach} from "node:test";
import assert from "node:assert/strict";
import {
    oneshotConfigured,
    submitUserOperation,
    getOperationStatus,
    getGasInUsdcEstimate,
    normaliseStatus,
    formatUsdc,
    toRelayerJson,
    verifyWebhookSignature,
    signWebhookBody,
    USDC_BASE,
    BASE_CHAIN_ID,
    type UserOperationRequest,
} from "./lib/oneshot.js";
import {
    harvestPath,
    buildHarvestUserOp,
    encodeHarvestCalldata,
    encodeTransferCalldata,
    sizeFeeAmount,
} from "./relay-harvest.js";
import {handleWebhook} from "./webhook-oneshot.js";

// ─── Mock HTTP ─────────────────────────────────────────────────────────────────

type RpcReply = {status?: number; result?: unknown; error?: {code: number; message: string}};
type MockFetch = ((input: string, init?: RequestInit) => Promise<Response>) & {
    calls: Array<{url: string; headers: Record<string, string>; body: any}>;
};

/** Build an injectable fetch that replies to JSON-RPC calls via `responder`. */
function mockFetch(responder: (method: string, body: any) => RpcReply): MockFetch {
    const calls: Array<{url: string; headers: Record<string, string>; body: any}> = [];
    const fn = (async (input: string, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        calls.push({url: input, headers: (init?.headers as Record<string, string>) ?? {}, body});
        const reply = responder(body.method, body);
        const status = reply.status ?? 200;
        const envelope = reply.error
            ? {jsonrpc: "2.0", id: body.id, error: reply.error}
            : {jsonrpc: "2.0", id: body.id, result: reply.result};
        return new Response(JSON.stringify(envelope), {status, headers: {"Content-Type": "application/json"}});
    }) as MockFetch;
    fn.calls = calls;
    return fn;
}

/** A minimal validated-shape user op: one tx, a signed-delegation context, two executions. */
const SAMPLE_USEROP: UserOperationRequest = {
    chainId: String(BASE_CHAIN_ID),
    transactions: [
        {
            permissionContext: [{delegate: "0x" + "2".repeat(40), delegator: "0x" + "1".repeat(40), signature: "0xabc"}],
            executions: [
                {target: USDC_BASE, value: "0", data: "0xa9059cbb"},
                {target: "0xa5A9E6D38Ff4b20e99f80039eD637EE1CC521cd2", value: "0", data: "0xddc63262"},
            ],
        },
    ],
    memo: "test",
};

// ─── Env hygiene ───────────────────────────────────────────────────────────────

const ENV_KEYS = ["ONESHOT_API_KEY", "ONESHOT_API_URL", "ONESHOT_DISABLE"];
const savedEnv: Record<string, string | undefined> = {};
afterEach(() => {
    for (const k of ENV_KEYS) {
        if (k in savedEnv) {
            if (savedEnv[k] === undefined) delete process.env[k];
            else process.env[k] = savedEnv[k];
            delete savedEnv[k];
        }
    }
});
function setEnv(k: string, v: string | undefined) {
    if (!(k in savedEnv)) savedEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
}

// ─── oneshotConfigured ───────────────────────────────────────────────────────────

describe("oneshotConfigured", () => {
    test("is ON BY DEFAULT (public relayer needs no key/URL)", () => {
        setEnv("ONESHOT_API_KEY", undefined);
        setEnv("ONESHOT_API_URL", undefined);
        setEnv("ONESHOT_DISABLE", undefined);
        assert.equal(oneshotConfigured(), true);
    });

    test("stays on with only a URL (no key needed)", () => {
        setEnv("ONESHOT_API_KEY", undefined);
        setEnv("ONESHOT_API_URL", "https://relayer.example/relayers");
        assert.equal(oneshotConfigured(), true);
    });

    test("ONESHOT_DISABLE=1 forces it off", () => {
        setEnv("ONESHOT_DISABLE", "1");
        assert.equal(oneshotConfigured(), false);
    });
});

// ─── toRelayerJson ─────────────────────────────────────────────────────────────

describe("toRelayerJson", () => {
    test("serializes bigints and Uint8Arrays to 0x-hex, recursing through arrays/objects", () => {
        const out = toRelayerJson({
            salt: 255n,
            bytesField: new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
            nested: {n: 16n, list: [1n, "0xkeep", true]},
            keepString: "0xabc",
            keepNumber: 7,
        }) as any;
        assert.equal(out.salt, "0xff");
        assert.equal(out.bytesField, "0xdeadbeef");
        assert.equal(out.nested.n, "0x10");
        assert.deepEqual(out.nested.list, ["0x1", "0xkeep", true]);
        assert.equal(out.keepString, "0xabc");
        assert.equal(out.keepNumber, 7);
    });

    test("passes null/undefined through", () => {
        assert.equal(toRelayerJson(null), null);
        assert.equal(toRelayerJson(undefined), undefined);
    });
});

// ─── submitUserOperation ─────────────────────────────────────────────────────────

describe("submitUserOperation", () => {
    test("posts NAMED-OBJECT params with permissionContext + executions, returns the taskId", async () => {
        const fetchImpl = mockFetch((method) => {
            assert.equal(method, "relayer_send7710Transaction");
            return {result: "0xtask_abc123"};
        });
        const res = await submitUserOperation({
            userOp: SAMPLE_USEROP,
            chainId: BASE_CHAIN_ID,
            config: {fetchImpl, apiUrl: "https://x/relayers"},
        });

        assert.equal(fetchImpl.calls.length, 1);
        const sent = fetchImpl.calls[0].body;
        assert.equal(sent.jsonrpc, "2.0");
        assert.equal(sent.method, "relayer_send7710Transaction");
        // params is an OBJECT (named), NOT a positional array.
        assert.ok(!Array.isArray(sent.params), "params is a named object, not an array");
        assert.equal(sent.params.chainId, String(BASE_CHAIN_ID));
        assert.equal(sent.params.transactions.length, 1);
        assert.ok(Array.isArray(sent.params.transactions[0].permissionContext), "permissionContext is an array");
        assert.equal(sent.params.transactions[0].executions.length, 2);
        assert.equal(sent.params.transactions[0].executions[0].target, USDC_BASE);
        assert.equal(sent.params.transactions[0].executions[0].value, "0");
        assert.equal(res.operationId, "0xtask_abc123");
        assert.equal(res.txHash, undefined);
    });

    test("sends NO Authorization header when no key is set (public relayer)", async () => {
        const fetchImpl = mockFetch(() => ({result: "0xt"}));
        await submitUserOperation({userOp: SAMPLE_USEROP, chainId: BASE_CHAIN_ID, config: {fetchImpl, apiUrl: "https://x"}});
        assert.equal(fetchImpl.calls[0].headers["Authorization"], undefined);
    });

    test("sends a Bearer header when an apiKey IS supplied (managed relayer)", async () => {
        const fetchImpl = mockFetch(() => ({result: "0xt"}));
        await submitUserOperation({userOp: SAMPLE_USEROP, chainId: BASE_CHAIN_ID, config: {fetchImpl, apiKey: "k", apiUrl: "https://x"}});
        assert.equal(fetchImpl.calls[0].headers["Authorization"], "Bearer k");
    });

    test("extracts operationId + txHash (hash) from an object result", async () => {
        const fetchImpl = mockFetch(() => ({result: {taskId: "0xtask_xyz", hash: "0xabc123"}}));
        const res = await submitUserOperation({userOp: SAMPLE_USEROP, chainId: BASE_CHAIN_ID, config: {fetchImpl}});
        assert.equal(res.operationId, "0xtask_xyz");
        assert.equal(res.txHash, "0xabc123");
    });

    test("defaults chainId from the call when the userOp omits it", async () => {
        const fetchImpl = mockFetch(() => ({result: "0xt1"}));
        const userOp: UserOperationRequest = {
            transactions: [{permissionContext: [{}], executions: [{target: ("0x" + "1".repeat(40)) as any, value: "0", data: "0x"}]}],
        };
        await submitUserOperation({userOp, chainId: 8453, config: {fetchImpl}});
        assert.equal(fetchImpl.calls[0].body.params.chainId, "8453");
    });

    test("includes the price-lock context on send when present", async () => {
        const fetchImpl = mockFetch(() => ({result: "0xt"}));
        const withCtx: UserOperationRequest = {...SAMPLE_USEROP, context: {locked: "quote"}};
        await submitUserOperation({userOp: withCtx, chainId: BASE_CHAIN_ID, config: {fetchImpl}});
        assert.deepEqual(fetchImpl.calls[0].body.params.context, {locked: "quote"});
    });

    test("throws on a JSON-RPC error member", async () => {
        const fetchImpl = mockFetch(() => ({error: {code: -32000, message: "redemption failed"}}));
        await assert.rejects(
            () => submitUserOperation({userOp: SAMPLE_USEROP, chainId: BASE_CHAIN_ID, config: {fetchImpl}}),
            /redemption failed/,
        );
    });

    test("throws on a non-2xx HTTP status", async () => {
        const fetchImpl = mockFetch(() => ({status: 503, result: "ignored"}));
        await assert.rejects(
            () => submitUserOperation({userOp: SAMPLE_USEROP, chainId: BASE_CHAIN_ID, config: {fetchImpl}}),
            /HTTP 503/,
        );
    });
});

// ─── getOperationStatus ─────────────────────────────────────────────────────────

describe("getOperationStatus", () => {
    test("sends {id, logs:true} and parses a non-terminal code (110) as pending", async () => {
        const fetchImpl = mockFetch((method, body) => {
            assert.equal(method, "relayer_getStatus");
            assert.equal(body.params.id, "0xtask_1");
            assert.equal(body.params.logs, true);
            return {result: {status: 110}};
        });
        const s = await getOperationStatus("0xtask_1", {fetchImpl});
        assert.equal(s.status, "pending");
        assert.equal(s.rawStatus, 110);
    });

    test("parses 200 (Confirmed) as mined and surfaces the tx hash", async () => {
        const fetchImpl = mockFetch(() => ({result: {status: 200, hash: "0xdeadbeef"}}));
        const s = await getOperationStatus("0xtask_2", {fetchImpl});
        assert.equal(s.status, "mined");
        assert.equal(s.txHash, "0xdeadbeef");
    });

    test("parses 500 (Reverted) as failed and surfaces the message", async () => {
        const fetchImpl = mockFetch(() => ({result: {status: 500, message: "out of gas"}}));
        const s = await getOperationStatus("0xtask_3", {fetchImpl});
        assert.equal(s.status, "failed");
        assert.equal(s.error, "out of gas");
    });

    test("normaliseStatus maps the numeric 1Shot vocabulary", () => {
        assert.equal(normaliseStatus(100), "pending");
        assert.equal(normaliseStatus(110), "pending");
        assert.equal(normaliseStatus(200), "mined");
        assert.equal(normaliseStatus(400), "failed");
        assert.equal(normaliseStatus(500), "failed");
        assert.equal(normaliseStatus(999), "pending"); // unknown → pending
    });
});

// ─── getGasInUsdcEstimate ─────────────────────────────────────────────────────────

describe("getGasInUsdcEstimate", () => {
    test("parses requiredPaymentAmount as USDC atoms and exposes context + paymentTokenAddress", async () => {
        // 10466 atoms of 6-decimal USDC = 0.010466 USDC (the validated live value).
        const fetchImpl = mockFetch((method) => {
            assert.equal(method, "relayer_estimate7710Transaction");
            return {
                result: {
                    success: true,
                    requiredPaymentAmount: "10466",
                    gasUsed: "120000",
                    context: {locked: true},
                    paymentTokenAddress: USDC_BASE,
                },
            };
        });
        const est = await getGasInUsdcEstimate(SAMPLE_USEROP, BASE_CHAIN_ID, {fetchImpl});
        assert.equal(est.usdcAtoms, 10466n);
        assert.equal(est.usdc, "0.010466");
        assert.equal(est.success, true);
        assert.equal(est.gasUsed, "120000");
        assert.deepEqual(est.context, {locked: true});
        assert.equal(est.paymentTokenAddress, USDC_BASE);
    });

    test("estimate sends NAMED-OBJECT params and OMITS any inbound context", async () => {
        const withContext: UserOperationRequest = {...SAMPLE_USEROP, context: {stale: true}};
        const fetchImpl = mockFetch(() => ({result: {requiredPaymentAmount: "1000000"}}));
        const est = await getGasInUsdcEstimate(withContext, BASE_CHAIN_ID, {fetchImpl});
        const sent = fetchImpl.calls[0].body.params;
        assert.ok(!Array.isArray(sent), "params is a named object");
        assert.equal(sent.chainId, String(BASE_CHAIN_ID));
        assert.equal(sent.context, undefined, "estimate omits any inbound context");
        assert.equal(est.usdc, "1"); // 1_000_000 atoms = 1.0 USDC
    });

    test("formatUsdc handles whole, fractional, trailing-zero, and zero amounts", () => {
        assert.equal(formatUsdc(0n), "0");
        assert.equal(formatUsdc(1_000_000n), "1");
        assert.equal(formatUsdc(1_500_000n), "1.5");
        assert.equal(formatUsdc(10466n), "0.010466");
        assert.equal(formatUsdc(100n), "0.0001");
    });
});

// ─── Webhook signature verification ─────────────────────────────────────────────

describe("verifyWebhookSignature", () => {
    const SECRET = "super-secret";
    const BODY = JSON.stringify({taskId: "0xt1", status: 200});

    test("accepts a valid HMAC signature", () => {
        const sig = signWebhookBody(BODY, SECRET);
        assert.equal(verifyWebhookSignature(BODY, sig, SECRET), true);
    });

    test("accepts a valid signature with a sha256= prefix", () => {
        const sig = "sha256=" + signWebhookBody(BODY, SECRET);
        assert.equal(verifyWebhookSignature(BODY, sig, SECRET), true);
    });

    test("rejects a tampered body", () => {
        const sig = signWebhookBody(BODY, SECRET);
        assert.equal(verifyWebhookSignature(BODY + "x", sig, SECRET), false);
    });

    test("rejects a wrong secret, a missing header, and an empty secret", () => {
        const sig = signWebhookBody(BODY, SECRET);
        assert.equal(verifyWebhookSignature(BODY, sig, "other-secret"), false);
        assert.equal(verifyWebhookSignature(BODY, undefined, SECRET), false);
        assert.equal(verifyWebhookSignature(BODY, sig, ""), false);
    });
});

// ─── Webhook receiver (handleWebhook) ─────────────────────────────────────────────

describe("handleWebhook", () => {
    const SECRET = "hook-secret";
    const PAYLOAD = {taskId: "0xtask_99", status: 200, hash: "0xabc"};
    const BODY = JSON.stringify(PAYLOAD);

    test("accepts a correctly-signed payload (200) and appends a timestamped log line", () => {
        const appended: string[] = [];
        const sig = signWebhookBody(BODY, SECRET);
        const res = handleWebhook(BODY, sig, {secret: SECRET, nowIso: "2026-06-13T00:00:00.000Z", appendImpl: (l) => appended.push(l)});
        assert.equal(res.status, 200);
        assert.equal(res.payload?.taskId, "0xtask_99");
        assert.equal(appended.length, 1);
        const logged = JSON.parse(appended[0]);
        assert.equal(logged.receivedAt, "2026-06-13T00:00:00.000Z");
        assert.equal(logged.taskId, "0xtask_99");
        assert.equal(logged.status, 200);
    });

    test("rejects a bad signature with 401 and writes nothing", () => {
        const appended: string[] = [];
        const res = handleWebhook(BODY, "deadbeef", {secret: SECRET, appendImpl: (l) => appended.push(l)});
        assert.equal(res.status, 401);
        assert.equal(appended.length, 0);
    });

    test("returns 500 when no secret is configured", () => {
        const res = handleWebhook(BODY, "anything", {secret: ""});
        assert.equal(res.status, 500);
    });

    test("returns 400 on a valid signature over an invalid JSON body", () => {
        const bad = "not json";
        const sig = signWebhookBody(bad, SECRET);
        const res = handleWebhook(bad, sig, {secret: SECRET, appendImpl: () => {}});
        assert.equal(res.status, 400);
    });
});

// ─── relay-harvest path selection + userOp build + fee sizing ──────────────────────

describe("relay-harvest", () => {
    test("harvestPath selects 'oneshot' by default (public relayer on)", () => {
        setEnv("ONESHOT_DISABLE", undefined);
        assert.equal(harvestPath(), "oneshot");
    });

    test("harvestPath falls back to 'direct' when ONESHOT_DISABLE=1", () => {
        setEnv("ONESHOT_DISABLE", "1");
        assert.equal(harvestPath(), "direct");
    });

    test("encodeHarvestCalldata emits the harvest(uint256) selector", () => {
        const data = encodeHarvestCalldata(1_000_000n);
        // selector for harvest(uint256) is 0xddc63262 (matches the keeper grant's AllowedMethods terms).
        assert.ok(data.startsWith("0xddc63262"), `expected harvest selector, got ${data.slice(0, 10)}`);
    });

    test("encodeTransferCalldata emits the ERC-20 transfer(address,uint256) selector", () => {
        const data = encodeTransferCalldata(("0x" + "e".repeat(40)) as `0x${string}`, 12345n);
        // canonical ERC-20 transfer selector is 0xa9059cbb.
        assert.ok(data.startsWith("0xa9059cbb"), `expected transfer selector, got ${data.slice(0, 10)}`);
    });

    test("buildHarvestUserOp emits [feeTransfer, harvest] with the signed-delegation context", () => {
        const ctx = [{delegate: "0x1", signature: "0xsig"}];
        const op = buildHarvestUserOp(2_000_000n, 12000n, ctx);
        assert.equal(op.chainId, String(BASE_CHAIN_ID));
        assert.equal(op.transactions.length, 1);
        const tx = op.transactions[0];
        assert.deepEqual(tx.permissionContext, ctx);
        assert.equal(tx.executions.length, 2);
        // execution[0] = USDC fee transfer; execution[1] = vault harvest.
        assert.equal(tx.executions[0].target.toLowerCase(), USDC_BASE.toLowerCase());
        assert.ok(tx.executions[0].data.startsWith("0xa9059cbb"), "fee execution is a transfer");
        assert.ok(tx.executions[1].data.startsWith("0xddc63262"), "second execution is harvest");
        assert.equal(tx.executions[1].target.toLowerCase(), "0xa5A9E6D38Ff4b20e99f80039eD637EE1CC521cd2".toLowerCase());
    });

    test("sizeFeeAmount adds the larger of +20% or the floor buffer, then caps", () => {
        // small required → floor buffer dominates (2000 atoms default).
        assert.equal(sizeFeeAmount(1000n, 2000n, 1_000_000n), 1000n + 2000n);
        // large required → 20% dominates.
        assert.equal(sizeFeeAmount(100_000n, 2000n, 1_000_000n), 100_000n + 20_000n);
        // cap clamps a runaway quote.
        assert.equal(sizeFeeAmount(5_000_000n, 2000n, 1_000_000n), 1_000_000n);
        // the validated live value: 10466 + max(20% = 2093, 2000) = 12559.
        assert.equal(sizeFeeAmount(10466n, 2000n, 1_000_000n), 12559n);
    });

    test("sizeFeeAmount rejects a negative required amount", () => {
        assert.throws(() => sizeFeeAmount(-1n), /must be >= 0/);
    });
});
