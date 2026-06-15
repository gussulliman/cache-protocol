import {account, walletClient} from "./viem.js";
import {env} from "./env.js";

type ChallengeResponse = {
    message: string;
    nonce: string;
    expires_at: number;
};

type AuthKeyResponse = {
    id: string;
    api_key: string;
    key_prefix: string;
    wallet: string;
};

export type Offer = {
    id: string;
    model: string;
    seller_base_url: string;
    price_input_per_1m?: number;
    price_output_per_1m?: number;
    cost_multiplier?: number;
    cap_daily_usd?: number;
    cap_weekly_usd?: number;
    cap_monthly_usd?: number;
    payout_address?: string;
    active: boolean;
};

// Shape returned by Surplus's POST /api/inference/sellers/discover (verified 2026-05-25).
// The historical shape was {models: [{model, price_input_per_1m, ...}]} — Surplus has since
// switched to a richer schema. `marketplaceName` is the canonical model identifier (matches
// the buyer-facing /api/inference/markets `model` field), `providerId` is the upstream
// provider's name. We use `marketplaceName` when creating offers since that's what buyers
// query for.
type DiscoverModel = {
    providerId: string;
    marketplaceName: string;
    displayName?: string;
    pricing?: {
        input?: number;
        output?: number;
        cacheRead?: number;
    };
    contextLength?: number;
    maxCompletionTokens?: number;
    isRegistered?: boolean;
    hasProviderMapping?: boolean;
    supportNote?: string;
};

type DiscoverResponse = {
    models: DiscoverModel[];
};

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
    const url = `${env.surplusBaseUrl}${path}`;
    // Retry on transient 429 "slow down" rate limits with linear backoff. The per-wallet ACTIVE-key
    // cap (a 429 with type "rate_limit_error" but message about "active seller keys") is NOT
    // transient — don't retry that one, it'd just burn the backoff and fail anyway.
    const maxAttempts = 5;
    for (let attempt = 1; ; attempt++) {
        const res = await fetch(url, {
            ...init,
            headers: {"Content-Type": "application/json", ...(init.headers ?? {})},
        });
        if (res.ok) return (await res.json()) as T;

        const body = await res.text();
        const retriable = res.status === 429 && /slow down|rate.?limit.?exceeded/i.test(body);
        if (retriable && attempt < maxAttempts) {
            await new Promise((r) => setTimeout(r, 3000 * attempt));
            continue;
        }
        throw new Error(`Surplus ${init.method ?? "GET"} ${path} -> ${res.status}: ${body}`);
    }
}

/** Fetch a fresh SIWE challenge + signature for the operator wallet. */
async function siwe(): Promise<{message: string; signature: `0x${string}`}> {
    const challenge = await call<ChallengeResponse>(
        `/api/inference/sellers/auth/challenge?address=${account.address}`,
    );
    const signature = await walletClient.signMessage({message: challenge.message});
    return {message: challenge.message, signature};
}

// Surplus caps a wallet at 25 ACTIVE seller keys. Each authenticate() call mints a brand-new key,
// so a never-expiring key per cron tick fills that cap within ~a day and then every auth 429s.
// We set a short TTL so keys self-expire long before they accumulate. The longest-lived caller is
// register-seller's full reconcile (a few minutes), so 1h is comfortably generous.
const SELLER_KEY_TTL_MS = 60 * 60 * 1000;

/** SIWE-authenticate the operator wallet and return a fresh, short-lived seller API key. */
export async function authenticate(): Promise<string> {
    const {message, signature} = await siwe();

    const auth = await call<AuthKeyResponse>("/api/inference/sellers/auth/key", {
        method: "POST",
        body: JSON.stringify({
            message,
            signature,
            label: "surplusdiem-operator",
            expires_at: Date.now() + SELLER_KEY_TTL_MS,
        }),
    });

    return auth.api_key;
}

export type SellerKeyInfo = {
    id: string;
    key_prefix: string;
    label: string | null;
    expires_at: number | null;
    created_at: number;
    last_used_at: number | null;
    revoked: boolean;
    revoked_at: number | null;
};

/**
 * List the wallet's seller keys. Requires a FRESH wallet signature (an existing si_seller_ key is
 * deliberately NOT accepted), so this is a POST carrying the SIWE message+signature in the body.
 */
export async function listSellerKeys(): Promise<SellerKeyInfo[]> {
    const body = await siwe();
    const res = await call<{keys: SellerKeyInfo[]}>("/api/inference/sellers/auth/keys", {
        method: "POST",
        body: JSON.stringify(body),
    });
    return res.keys;
}

/** Revoke a seller key by id. Also requires a fresh wallet signature (in the request body). */
export async function revokeSellerKey(keyId: string): Promise<void> {
    const body = await siwe();
    await call<{revoked: boolean; key_id: string}>(`/api/inference/sellers/auth/key/${keyId}`, {
        method: "DELETE",
        body: JSON.stringify(body),
    });
}

function authed(sellerKey: string): HeadersInit {
    return {Authorization: `Bearer ${sellerKey}`};
}

export async function listOffers(sellerKey: string): Promise<Offer[]> {
    return call<Offer[]>("/api/inference/sellers/offers", {
        headers: authed(sellerKey),
    });
}

export async function discoverModels(sellerKey: string, providerApiKey: string, baseUrl: string) {
    return call<DiscoverResponse>("/api/inference/sellers/discover", {
        method: "POST",
        headers: authed(sellerKey),
        body: JSON.stringify({api_key: providerApiKey, base_url: baseUrl}),
    });
}

export type CreateOfferInput = {
    model: string;
    api_key: string;
    seller_base_url: string;
    cost_multiplier?: number;
    price_input_per_1m?: number;
    price_output_per_1m?: number;
    cap_daily_usd?: number;
    cap_weekly_usd?: number;
    cap_monthly_usd?: number;
    payout_address?: string;
};

export async function createOffer(sellerKey: string, input: CreateOfferInput): Promise<Offer> {
    return call<Offer>("/api/inference/sellers/offers", {
        method: "POST",
        headers: authed(sellerKey),
        body: JSON.stringify(input),
    });
}

/// Patch fields. Caps can be set to a number, or to `null` to explicitly clear them on Surplus's
/// side (assumed semantics — Surplus docs don't enumerate clearing behaviour; verify if it matters).
export type UpdateOfferInput = {
    cost_multiplier?: number;
    price_input_per_1m?: number;
    price_output_per_1m?: number;
    cap_daily_usd?: number | null;
    cap_weekly_usd?: number | null;
    cap_monthly_usd?: number | null;
    payout_address?: string;
};

export async function patchOffer(
    sellerKey: string,
    offerId: string,
    patch: UpdateOfferInput,
): Promise<Offer> {
    return call<Offer>(`/api/inference/sellers/offers/${offerId}`, {
        method: "PATCH",
        headers: authed(sellerKey),
        body: JSON.stringify(patch),
    });
}
