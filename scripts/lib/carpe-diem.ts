/**
 * carpe-diem.xyz API client.
 *
 * @deprecated SHELVED 2026-06-06 (Angus reframe). carpe-diem is NOT a true
 * seller-managed marketplace: a provider hands its Venice key to carpe-diem's TEE
 * and carpe-diem sets the price, sells the capacity, and pays back only 65% (35%
 * take). That is a **managed-capacity vault** (custody of our daily allowance),
 * not a venue where we sell *through* on our own terms. STRATEGY §11 spirit applies
 * — we do not outsource our daily allowance to other people's vaults. The whole
 * carpe-diem channel is therefore SHELVED: the pricer no longer runs it by default
 * and `carpeDiemConfigured()` returns false unless `CARPE_DIEM_BASE_URL` is set
 * explicitly (by default it is not). Code is retained, not deleted, so it can be
 * reconsidered only if the structure becomes truly seller-managed (we set the
 * price, we keep 100% minus a flat marketplace fee). See AGENT_BACKLOG `CD-SHELVED`.
 *
 * ┌──────────────────────────────────────────────────────────────────────────┐
 * │  STATUS: shapes VERIFIED against public docs on 2026-06-06                  │
 * │  (carpe-diem.xyz/docs, /docs/api, /provide, /trust — read-only, no auth).   │
 * │                                                                            │
 * │  ✅ Verified-shape, read-only:  provider yield/stats/usage reads.           │
 * │  ⛔ DO NOT RUN (write, needs live-test):  provisionVeniceKey / revoke*.      │
 * │     A few details are still gaps — the exact path mount prefix, the DELETE  │
 * │     auth header, and the on-chain withdrawDiem ABI (see CARPE_DIEM_SPEC.md  │
 * │     "Open gaps"). Angus must live-test these before the first real call.   │
 * │                                                                            │
 * │  Headline: carpe-diem is a MARKETPLACE, not a vault, and it has NO          │
 * │  provider-priced offer book. A provider just provisions ONE Venice key      │
 * │  into the TEE; carpe-diem prices + sells the capacity and pays 65% in DIEM  │
 * │  to the SIGNING wallet. The CdOffer/CdMarket "offer-book" types lower in    │
 * │  this file are the OLD INFERRED model — they do NOT exist on the live API.  │
 * │  They are retained only so the experimental pricer (pricer.ts) keeps        │
 * │  compiling. See backlog CD-DIVERGE-1.                                       │
 * └──────────────────────────────────────────────────────────────────────────┘
 *
 * Provider auth: a per-request EIP-191 (personal_sign) signature over a
 * timestamped message — NOT the SIWE→JWT flow. Payout: DIEM directly to the
 * signing wallet (no per-offer payout_address field).
 *
 * See CARPE_DIEM_SPEC.md for the full verified reference and open gaps.
 */
import {account, walletClient} from "./viem.js";
import {env} from "./env.js";

// Default to the documented operator API root. The /tee, /provider, /providers
// paths are documented as bare paths and are INFERRED to mount here — verify the
// exact prefix before any live write call (CARPE_DIEM_SPEC.md gap #1).
const BASE_URL = (process.env.CARPE_DIEM_BASE_URL ?? "https://carpe-diem.xyz/api/operator").replace(/\/$/, "");

// ─── HTTP helper ─────────────────────────────────────────────────────────────

async function call<T>(path: string, token: string | null, init: RequestInit = {}): Promise<T> {
    const url = `${BASE_URL}${path}`;
    const headers: Record<string, string> = {"Content-Type": "application/json"};
    if (token) headers["Authorization"] = `Bearer ${token}`;
    const res = await fetch(url, {...init, headers: {...headers, ...(init.headers ?? {})}});
    if (res.ok) return (await res.json()) as T;
    const body = await res.text();
    throw new Error(`CarpeDiem ${init.method ?? "GET"} ${path} -> ${res.status}: ${body.slice(0, 300)}`);
}

// ═══════════════════════════════════════════════════════════════════════════
//  VERIFIED SURFACE (carpe-diem.xyz/docs/api, 2026-06-06)
// ═══════════════════════════════════════════════════════════════════════════

// ─── Provider provisioning (write — DO NOT RUN until live-tested) ─────────────

/** Verified response shape of POST /tee/provision. */
export type ProvisionResponse = {
    status: string; // "Provisioned"
    provider: string; // 0x… signing wallet — this is the DIEM payout recipient
    keyId: string; // 16-hex
    persist: boolean;
    [k: string]: unknown; // docs note additional count fields, shape not fully published
};

/**
 * Build the EIP-191 message carpe-diem requires for /tee/provision.
 * The message MUST carry a fresh `Timestamp:` line (rejected if >5 min old).
 * Template is taken verbatim from carpe-diem.xyz/docs/api.
 */
export function buildProvisionMessage(wallet: string, timestampMs: number): string {
    return ["Provision Venice API key", `Wallet: ${wallet}`, `Timestamp: ${timestampMs}`].join("\n");
}

/**
 * ⛔ DO NOT RUN until live-tested. Provisions a Venice inference key into the
 * carpe-diem TEE. DIEM payouts accrue to `account.address` (the signer) — there
 * is no payout_address parameter (see CARPE_DIEM_SPEC.md payout-recipient note).
 *
 * @param veniceApiKey  a fresh inference-only Venice key (NOT the Surplus key)
 * @param persist       true = encrypted-at-rest, false = RAM-only (re-provision after reboot)
 */
export async function provisionVeniceKey(veniceApiKey: string, persist: boolean): Promise<ProvisionResponse> {
    const wallet = account.address;
    const message = buildProvisionMessage(wallet, Date.now());
    const signature = await walletClient.signMessage({message});
    return call<ProvisionResponse>("/tee/provision", null, {
        method: "POST",
        body: JSON.stringify({apiKey: veniceApiKey, message, signature, persist}),
    });
}

/**
 * ⛔ DO NOT RUN until live-tested. Revoke a single provisioned key.
 * NOTE: the wallet-signature auth header for this DELETE is undocumented
 * (CARPE_DIEM_SPEC.md gap #3); a token may be required. Left unauthenticated
 * here deliberately so a live test surfaces the real requirement.
 */
export async function revokeProviderKey(address: string, keyId: string, token: string | null = null): Promise<void> {
    await call<unknown>(`/tee/providers/${address}/keys/${keyId}`, token, {method: "DELETE"});
}

/** ⛔ DO NOT RUN until live-tested. Revoke the whole provider (all keys). */
export async function revokeProvider(address: string, token: string | null = null): Promise<void> {
    await call<unknown>(`/tee/providers/${address}`, token, {method: "DELETE"});
}

// ─── Provider read endpoints (verified-shape, read-only) ──────────────────────

/** Verified shape of GET /providers/:wallet/yield. */
export type CdProviderYield = {
    apr24h?: number | null;
    apr7d?: number | null;
    rewards24hDiem?: number | null;
    [k: string]: unknown;
};

/** Verified shape of one row from GET /providers/:wallet/rewards/daily. */
export type CdDailyReward = {
    consumedUsd?: number | null;
    rewardDiem?: number | null;
    rewardUsd?: number | null;
    aprPct?: number | null;
    [k: string]: unknown;
};

export async function getProviderYield(wallet: string): Promise<CdProviderYield> {
    return call<CdProviderYield>(`/providers/${wallet}/yield`, null);
}

export async function getProviderDailyRewards(wallet: string): Promise<CdDailyReward[]> {
    return call<CdDailyReward[]>(`/providers/${wallet}/rewards/daily`, null);
}

export async function getProviderStats(token: string | null = null): Promise<unknown> {
    return call<unknown>("/provider/stats", token);
}

export async function getProviderUsage(token: string | null = null): Promise<unknown> {
    return call<unknown>("/provider/usage", token);
}

// ═══════════════════════════════════════════════════════════════════════════
//  ⚠️  LEGACY INFERRED OFFER MODEL — NOT PRESENT ON THE LIVE API
//
//  carpe-diem providers do NOT create/price/list per-model offers. The types and
//  functions below were inferred before docs verification (2026-06-06) and are
//  CONTRADICTED by the live API: there is no /api/offers, /api/markets,
//  /api/payouts, /api/auth/challenge or /api/auth/login. They are retained ONLY
//  so the experimental multi-channel pricer (pricer.ts) keeps compiling. Do not
//  build new code on these. See backlog CD-DIVERGE-1 — the pricer's carpe-diem
//  channel must be reworked from "price offers" to "provision + monitor yield".
// ═══════════════════════════════════════════════════════════════════════════

/** @deprecated inferred — no such object on the live carpe-diem API. */
export type CdOffer = {
    id: string;
    model: string;
    price_input_per_1m: number;
    price_output_per_1m: number;
    payout_address: string;
    cap_daily_usd?: number;
    active: boolean;
};

/** @deprecated inferred — no such object on the live carpe-diem API. */
export type CdMarket = {
    model: string;
    display_name?: string;
    offers: CdOfferBookEntry[];
    direct_price?: {
        input_per_1m?: number | null;
        output_per_1m?: number | null;
    };
    volume_24h_usd?: number | null;
};

/** @deprecated inferred — no such object on the live carpe-diem API. */
export type CdOfferBookEntry = {
    offer_id: string;
    price_input_per_1m?: number | null;
    price_output_per_1m?: number | null;
    available?: boolean | null;
    healthy?: boolean | null;
    volume_24h_usd?: number | null;
};

/** @deprecated inferred — no such object on the live carpe-diem API. */
export type CdPayout = {
    id: string;
    model: string;
    amount_diem: number;
    tx_hash: string;
    timestamp: number;
};

/**
 * @deprecated inferred — carpe-diem provider auth is a per-request EIP-191
 * signature (see provisionVeniceKey), NOT a SIWE challenge/login → bearer token.
 * There is no /api/auth/challenge or /api/auth/login endpoint. DO NOT RUN.
 */
export async function authenticate(): Promise<string> {
    throw new Error(
        "carpe-diem.authenticate() is an inferred no-op: the live API has no /api/auth/login. "
            + "Provider ops use a per-request EIP-191 signature — see provisionVeniceKey(). See CARPE_DIEM_SPEC.md.",
    );
}

/** @deprecated inferred — no /api/markets on the live API. DO NOT RUN. */
export async function listMarkets(): Promise<CdMarket[]> {
    return call<CdMarket[]>("/api/markets", null);
}

/** @deprecated inferred — no /api/markets on the live API. DO NOT RUN. */
export async function getMarket(model: string): Promise<CdMarket | null> {
    try {
        return await call<CdMarket>(`/api/markets/${encodeURIComponent(model)}`, null);
    } catch (e) {
        if ((e as Error).message.includes("404")) return null;
        throw e;
    }
}

/** @deprecated inferred — no /api/offers on the live API. DO NOT RUN. */
export async function listOffers(token: string): Promise<CdOffer[]> {
    return call<CdOffer[]>("/api/offers", token);
}

export type CreateOfferParams = {
    model: string;
    price_input_per_1m: number;
    price_output_per_1m: number;
    payout_address: string;
    cap_daily_usd?: number;
};

/** @deprecated inferred — no /api/offers on the live API. DO NOT RUN. */
export async function createOffer(token: string, params: CreateOfferParams): Promise<CdOffer> {
    return call<CdOffer>("/api/offers", token, {
        method: "POST",
        body: JSON.stringify(params),
    });
}

export type PatchOfferParams = {
    price_input_per_1m?: number;
    price_output_per_1m?: number;
    active?: boolean;
};

/** @deprecated inferred — no /api/offers on the live API. DO NOT RUN. */
export async function patchOffer(token: string, offerId: string, params: PatchOfferParams): Promise<CdOffer> {
    return call<CdOffer>(`/api/offers/${offerId}`, token, {
        method: "PATCH",
        body: JSON.stringify(params),
    });
}

/** @deprecated inferred — no /api/offers on the live API. DO NOT RUN. */
export async function deleteOffer(token: string, offerId: string): Promise<void> {
    await call<unknown>(`/api/offers/${offerId}`, token, {method: "DELETE"});
}

/** @deprecated inferred — no /api/payouts on the live API. DO NOT RUN. */
export async function listPayouts(token: string): Promise<CdPayout[]> {
    return call<CdPayout[]>("/api/payouts", token);
}

// ─── Env validation ──────────────────────────────────────────────────────────

/**
 * @deprecated SHELVED 2026-06-06 — the carpe-diem channel is off by default.
 *
 * Returns true ONLY if `CARPE_DIEM_BASE_URL` is explicitly set, which by default it
 * is NOT. This is the shelf-gate: the pricer omits carpe-diem from its default
 * channel list and only adds it back when an operator deliberately opts in by
 * setting the env var. Retained for reconsideration if carpe-diem ever becomes
 * truly seller-managed (we set price, keep 100% minus a flat fee). See `CD-SHELVED`.
 */
export function carpeDiemConfigured(): boolean {
    return !!process.env.CARPE_DIEM_BASE_URL && !!env.vaultAddress;
}
