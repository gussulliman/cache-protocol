/**
 * oneshot.ts — thin client for 1Shot API's permissionless gas-abstraction
 * relayer (EIP-7710 / ERC-7710 delegation redemption).
 *
 * ┌──────────────────────────────────────────────────────────────────────────┐
 * │  WHY 1Shot. cache.'s keeper role lives in a MetaMask Smart Account (an       │
 * │  already-deployed Hybrid DeleGator at 0x12f6…109A) behind scoped,           │
 * │  time-bounded ERC-7710 delegations. The PUBLIC 1Shot relayer redeems those  │
 * │  delegations for us: it bundles the executions, pays the L1/L2 gas, and is   │
 * │  paid back in **USDC** — NOT from a managed account, but by INCLUDING a USDC │
 * │  transfer to 1Shot's fee collector AS ONE OF THE EXECUTIONS in the same      │
 * │  batch, run as the delegator. No operator EOA ever signs or holds gas.       │
 * └──────────────────────────────────────────────────────────────────────────┘
 *
 * VERIFICATION STATUS (2026-06-13): the request/response shapes below are no
 * longer inferred — they were VALIDATED end-to-end against the live public
 * relayer (relayer_estimate7710Transaction returned success:true with a real
 * requiredPaymentAmount). The validated facts the code now encodes:
 *
 *   - Endpoint: https://relayer.1shotapi.com/relayers — PUBLIC. No auth header,
 *     no account/API key needed (confirmed identical with and without auth).
 *   - JSON-RPC `params` is an OBJECT (named), NOT a positional array.
 *   - estimate/send params:
 *       { chainId, transactions: [ { permissionContext: [<signed delegation OBJ>],
 *                                    executions: [ { target, value:"0", data }, … ] } ] }
 *     `permissionContext` is an ARRAY holding the SIGNED DELEGATION OBJECT — every
 *     bigint/Uint8Array serialized to 0x-hex (see toRelayerJson). It is NOT the
 *     abi-encoded hex blob the old code sent (that was the bug).
 *     `authorizationList` (EIP-7702 first-use upgrade) is NOT needed — our Smart
 *     Account is already deployed.
 *   - estimate returns { success, requiredPaymentAmount (USDC atoms, 6dp),
 *     gasUsed, context (signed price-lock quote — pass into send),
 *     paymentTokenAddress }.
 *   - send returns a taskId (string "0x…").
 *   - relayer_getStatus params: { id: taskId, logs: true }. Numeric status codes:
 *     100 Pending, 110 Submitted, 200 Confirmed, 400 Rejected, 500 Reverted.
 *     result: { status, message?, hash? }.
 *
 * Env-free at module load (no viem, no env.ts import) so `tsc --noEmit` and
 * `node --test` stay light. node:crypto (a builtin) is used for HMAC webhook
 * verification only.
 */

import {createHmac, timingSafeEqual} from "node:crypto";

export type Hex = `0x${string}`;

// ─── Configuration / gate ───────────────────────────────────────────────────────

/**
 * Public permissionless relayer endpoint (EIP-7710). This is the DEFAULT — the
 * relayer needs no key, so it is "on by default" and ONESHOT_API_URL only has to
 * be set to point at a different (e.g. sandbox) relayer.
 */
export const DEFAULT_ONESHOT_RELAYER_URL = "https://relayer.1shotapi.com/relayers";

/** USDC on Base (6 decimals) — the token cache. pays relayer gas in. */
export const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as const;
export const USDC_DECIMALS = 6;

/** Base mainnet chain id. */
export const BASE_CHAIN_ID = 8453;

/**
 * True iff the relayer is reachable — i.e. ONESHOT_API_URL is set OR we fall back
 * to the public relayer default. Because the public relayer needs NO key, this is
 * gated only on the URL (which itself defaults to the public endpoint), so 1Shot
 * is effectively ON BY DEFAULT.
 *
 * ONESHOT_API_KEY is OPTIONAL — supply it only when pointing at a managed/private
 * relayer that requires a bearer token. Setting ONESHOT_DISABLE=1 forces the
 * direct-signed fallback (e.g. local dev with no operator key for the SA signer).
 */
export function oneshotConfigured(): boolean {
    if (process.env.ONESHOT_DISABLE === "1") return false;
    return Boolean(process.env.ONESHOT_API_URL ?? DEFAULT_ONESHOT_RELAYER_URL);
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type OneshotClientConfig = {
    /** Relayer JSON-RPC URL. Defaults to ONESHOT_API_URL, then the public relayer. */
    apiUrl?: string;
    /** Bearer token / API key. OPTIONAL — the public relayer needs none. Defaults to ONESHOT_API_KEY. */
    apiKey?: string;
    /** Injected fetch — tests pass a mock so no network is touched. Defaults to global fetch. */
    fetchImpl?: FetchLike;
};

function resolveConfig(config: OneshotClientConfig = {}): Required<Omit<OneshotClientConfig, "apiKey">> & {apiKey?: string} {
    return {
        apiUrl: config.apiUrl ?? process.env.ONESHOT_API_URL ?? DEFAULT_ONESHOT_RELAYER_URL,
        apiKey: config.apiKey ?? process.env.ONESHOT_API_KEY,
        fetchImpl: config.fetchImpl ?? (globalThis.fetch as FetchLike),
    };
}

// ─── JSON-RPC transport ───────────────────────────────────────────────────────────

type JsonRpcResponse<T> = {jsonrpc: "2.0"; id: number | string; result?: T; error?: {code: number; message: string; data?: unknown}};

let rpcId = 0;

/**
 * POST a single JSON-RPC 2.0 call to the relayer. `params` is sent verbatim — the
 * validated relayer takes a NAMED-OBJECT params, so callers pass an object, not an
 * array. Throws on transport failure or a JSON-RPC `error` member.
 */
async function jsonRpc<T>(method: string, params: unknown, config: OneshotClientConfig = {}): Promise<T> {
    const {apiUrl, apiKey, fetchImpl} = resolveConfig(config);
    const headers: Record<string, string> = {"Content-Type": "application/json"};
    // Auth is OPTIONAL: the public relayer ignores it. Send it only if present so a
    // managed relayer still works, but absence is the normal, validated path.
    if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;

    const body = JSON.stringify({jsonrpc: "2.0", id: ++rpcId, method, params});
    const res = await fetchImpl(apiUrl, {method: "POST", headers, body});
    if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(`1Shot ${method} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
    }
    const json = (await res.json()) as JsonRpcResponse<T>;
    if (json.error) {
        throw new Error(`1Shot ${method} -> JSON-RPC ${json.error.code}: ${json.error.message}`);
    }
    if (json.result === undefined) {
        throw new Error(`1Shot ${method} -> empty result`);
    }
    return json.result;
}

// ─── Serialization helper ──────────────────────────────────────────────────────────

/**
 * Recursively serialize a value into the relayer's JSON wire form: bigints and
 * Uint8Arrays become 0x-hex, arrays/objects recurse, everything else passes
 * through. This is 1Shot's own example helper — the SIGNED DELEGATION OBJECT must
 * be passed through this before it goes into `permissionContext` (its `salt` is a
 * bigint and its byte fields may be Uint8Arrays depending on the kit version).
 */
export function toRelayerJson<T = unknown>(v: T): unknown {
    if (v == null) return v;
    if (typeof v === "bigint") return "0x" + v.toString(16);
    if (v instanceof Uint8Array) return "0x" + Buffer.from(v).toString("hex");
    if (Array.isArray(v)) return v.map(toRelayerJson);
    if (typeof v === "object") {
        const o: Record<string, unknown> = {};
        for (const [k, x] of Object.entries(v as Record<string, unknown>)) o[k] = toRelayerJson(x);
        return o;
    }
    return v;
}

// ─── UserOperation / transaction shapes ─────────────────────────────────────────────
//
// VALIDATED envelope. relayer_{estimate,send}7710Transaction take a `transactions`
// array; each transaction carries a `permissionContext` (an array holding the
// SIGNED DELEGATION OBJECT) and an `executions` array of {target,value,data}. The
// fee that pays the relayer is just ANOTHER execution (a USDC transfer) in the
// same batch — see relay-harvest.ts.

/** One execution the relayer runs as the delegator. target/value/data only. */
export type RelayExecution = {
    /** Target contract (the vault for harvest, USDC for the fee transfer). */
    target: Hex;
    /** Wei value as a decimal string; "0" for our calls. */
    value: string;
    /** ABI-encoded calldata for the call. */
    data: Hex;
};

/**
 * One relayed transaction = a signed delegation + a batch of executions it
 * authorizes. `permissionContext` is an ARRAY holding the signed delegation
 * OBJECT (already passed through toRelayerJson by the caller).
 */
export type RelayTransaction = {
    /** Signed delegation object(s) authorizing the executions, serialized for the wire. */
    permissionContext: unknown[];
    /** The executions to run as the delegator. */
    executions: RelayExecution[];
};

/** A 1Shot user-operation request (one or more relayed transactions on a chain). */
export type UserOperationRequest = {
    /** Decimal-string chain id (e.g. "8453"). Defaults to the submit/estimate chainId. */
    chainId?: string;
    transactions: RelayTransaction[];
    /**
     * Signed price-lock quote returned by `getGasInUsdcEstimate` (the estimate's
     * `context`). Pass it straight into `submitUserOperation` so the fee charged
     * matches the estimate (the quote expires quickly).
     */
    context?: unknown;
    /** Caller-supplied correlation tag / memo (not part of the relayer params). */
    memo?: string;
};

// ─── submitUserOperation ─────────────────────────────────────────────────────────

export type SubmitUserOperationParams = {
    userOp: UserOperationRequest;
    chainId: number;
    config?: OneshotClientConfig;
};

export type SubmitUserOperationResult = {
    /** 1Shot's internal operation id (the relayer's taskId — a "0x…" string). */
    operationId: string;
    /** Bundler tx hash, if the relayer returns one synchronously (usually it doesn't — poll/getStatus). */
    txHash?: Hex;
    raw: unknown;
};

/**
 * Build the validated named-object params for estimate/send from a UserOperation.
 * `context` is included only for send (the estimate omits it). The transactions
 * are passed through verbatim — the caller is responsible for having serialized
 * each permissionContext delegation via toRelayerJson.
 */
function buildRelayerParams(userOp: UserOperationRequest, chainId: number, includeContext: boolean): Record<string, unknown> {
    const params: Record<string, unknown> = {
        chainId: userOp.chainId ?? String(chainId),
        transactions: userOp.transactions.map((t) => ({
            permissionContext: t.permissionContext,
            executions: t.executions.map((e) => ({target: e.target, value: e.value ?? "0", data: e.data})),
        })),
    };
    if (includeContext && userOp.context !== undefined) params.context = userOp.context;
    return params;
}

/**
 * Submit a user operation to the public 1Shot relayer
 * (`relayer_send7710Transaction`). Returns the operation id (taskId) and, if
 * present, the bundler tx hash. Status is polled via getOperationStatus (the
 * webhook path stays available for status fan-out).
 *
 * Pass the estimate's `context` (the signed price-lock quote) on `userOp.context`
 * so the relayer charges the locked fee.
 */
export async function submitUserOperation(params: SubmitUserOperationParams): Promise<SubmitUserOperationResult> {
    const {userOp, chainId, config} = params;
    const payload = buildRelayerParams(userOp, chainId, /*includeContext*/ true);
    const result = await jsonRpc<unknown>("relayer_send7710Transaction", payload, config);
    return {operationId: extractOperationId(result), txHash: extractTxHash(result), raw: result};
}

/** A 1Shot send-call returns a taskId (string) or an object carrying one. Normalise. */
function extractOperationId(result: unknown): string {
    if (typeof result === "string") return result;
    if (result && typeof result === "object") {
        const o = result as Record<string, unknown>;
        const id = o.taskId ?? o.TaskId ?? o.id ?? o.operationId;
        if (typeof id === "string") return id;
    }
    throw new Error(`1Shot send: could not extract operation id from result: ${JSON.stringify(result).slice(0, 200)}`);
}

function extractTxHash(result: unknown): Hex | undefined {
    if (result && typeof result === "object") {
        const o = result as Record<string, unknown>;
        const h = o.hash ?? o.transactionHash ?? o.txHash;
        if (typeof h === "string" && /^0x[0-9a-fA-F]+$/.test(h)) return h as Hex;
    }
    return undefined;
}

// ─── getOperationStatus ─────────────────────────────────────────────────────────

export type OperationStatus = {
    /** Normalised to our 3-state model. 100/110→pending, 200→mined, 400/500→failed. */
    status: "pending" | "mined" | "failed";
    txHash?: Hex;
    error?: string;
    /** The raw 1Shot numeric status code (100/110/200/400/500). */
    rawStatus?: number;
    raw?: unknown;
};

/**
 * Map 1Shot's NUMERIC status codes onto our 3-state model:
 *   100 Pending, 110 Submitted → pending
 *   200 Confirmed              → mined
 *   400 Rejected, 500 Reverted → failed
 * Unknown codes are treated as pending (don't falsely declare success/failure).
 */
export function normaliseStatus(code: number): "pending" | "mined" | "failed" {
    if (code === 200) return "mined";
    if (code === 400 || code === 500) return "failed";
    return "pending"; // 100, 110, and any unknown code
}

/**
 * Poll the status of a submitted operation (`relayer_getStatus`, params
 * `{id, logs:true}`). The result carries a numeric `status`, an optional
 * `message`, and an optional `hash`.
 */
export async function getOperationStatus(operationId: string, config: OneshotClientConfig = {}): Promise<OperationStatus> {
    const result = await jsonRpc<unknown>("relayer_getStatus", {id: operationId, logs: true}, config);
    const rec = (result && typeof result === "object" ? (result as Record<string, unknown>) : {}) as Record<string, unknown>;
    const rawStatus = Number(rec.status ?? rec.Status ?? NaN);
    return {
        status: normaliseStatus(rawStatus),
        rawStatus: Number.isFinite(rawStatus) ? rawStatus : undefined,
        txHash: extractTxHash(result),
        error:
            typeof rec.message === "string"
                ? rec.message
                : typeof rec.error === "string"
                  ? (rec.error as string)
                  : typeof rec.reason === "string"
                    ? (rec.reason as string)
                    : undefined,
        raw: result,
    };
}

// ─── getGasInUsdcEstimate ─────────────────────────────────────────────────────────

export type GasInUsdcEstimate = {
    /** Required payment in USDC atoms (6-decimal integer). */
    usdcAtoms: bigint;
    /** Human-readable USDC amount, e.g. "0.010466". */
    usdc: string;
    /** Whether the relayer's validation/simulation succeeded. */
    success: boolean;
    /** Gas units the relayer simulated (decimal string), when present. */
    gasUsed?: string;
    /** Signed price-lock quote to pass back into submitUserOperation as `context`. */
    context?: unknown;
    /** The token the fee is denominated in (USDC on Base for us). */
    paymentTokenAddress?: Hex;
    raw: unknown;
};

/**
 * Estimate the gas cost of a user op denominated in USDC
 * (`relayer_estimate7710Transaction`). The returned `context` is a signed
 * price-lock quote — pass it straight into `submitUserOperation` (as
 * userOp.context) so the relayer charges what we estimated.
 *
 * `requiredPaymentAmount` comes back in payment-token atoms; for USDC on Base
 * that is 6-decimal integer atoms, surfaced both raw (bigint) and formatted.
 */
export async function getGasInUsdcEstimate(
    userOp: UserOperationRequest,
    chainId: number,
    config: OneshotClientConfig = {},
): Promise<GasInUsdcEstimate> {
    // The estimate takes the same shape as send, minus `context`.
    const payload = buildRelayerParams(userOp, chainId, /*includeContext*/ false);
    const result = await jsonRpc<Record<string, unknown>>("relayer_estimate7710Transaction", payload, config);

    const atomsRaw = result.requiredPaymentAmount ?? result.feeAmount ?? "0";
    const usdcAtoms = BigInt(String(atomsRaw));
    const gasUsedRaw = result.gasUsed;
    return {
        usdcAtoms,
        usdc: formatUsdc(usdcAtoms),
        success: result.success !== false,
        gasUsed: gasUsedRaw == null ? undefined : String(gasUsedRaw),
        context: result.context,
        paymentTokenAddress: typeof result.paymentTokenAddress === "string" ? (result.paymentTokenAddress as Hex) : undefined,
        raw: result,
    };
}

/** Format USDC atoms (6 decimals) as a decimal string, no rounding. */
export function formatUsdc(atoms: bigint): string {
    const neg = atoms < 0n;
    const a = neg ? -atoms : atoms;
    const whole = a / 1_000_000n;
    const frac = (a % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
    return `${neg ? "-" : ""}${whole}${frac ? "." + frac : ""}`;
}

// ─── Webhook payload + signature verification ───────────────────────────────────────

/**
 * The body 1Shot POSTs to a webhook on each status transition. Field set is
 * modelled on the relayer status vocabulary; status carries the numeric code.
 */
export type OneshotWebhookPayload = {
    /** The operation id (taskId) this event is about. */
    taskId: string;
    /** Numeric relayer status: 100 | 110 | 200 | 400 | 500. */
    status: number | string;
    chainId?: string;
    hash?: Hex;
    transactionHash?: Hex;
    /** Failure reason when status is Rejected/Reverted. */
    message?: string;
    error?: string;
    memo?: string;
    /** ISO-8601 emission time, if present. */
    timestamp?: string;
};

/** Header carrying the webhook signature. Overridable via ONESHOT_WEBHOOK_SIG_HEADER. */
export const DEFAULT_WEBHOOK_SIG_HEADER = "x-1shot-signature";

/**
 * Verify a webhook signature against the shared secret (ONESHOT_WEBHOOK_SECRET).
 *
 * We use HMAC-SHA256(rawBody, secret), hex-encoded, compared in constant time.
 * The provided signature may carry a scheme prefix (`sha256=<hex>`); both forms
 * are accepted. (1Shot's hosted relayer also offers Ed25519/JWKS-signed events;
 * we pin to a shared HMAC secret in env to match the Railway deployment model.)
 */
export function verifyWebhookSignature(rawBody: string, signatureHeader: string | undefined | null, secret: string): boolean {
    if (!signatureHeader || !secret) return false;
    const provided = signatureHeader.startsWith("sha256=") ? signatureHeader.slice(7) : signatureHeader;
    const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
    // Constant-time compare; lengths must match for timingSafeEqual.
    if (provided.length !== expected.length) return false;
    try {
        return timingSafeEqual(Buffer.from(provided, "hex"), Buffer.from(expected, "hex"));
    } catch {
        return false;
    }
}

/** Compute the HMAC signature for a body — used by tests and by any local signer. */
export function signWebhookBody(rawBody: string, secret: string): string {
    return createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
}
