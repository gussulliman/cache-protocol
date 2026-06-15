import "dotenv/config";

function required(name: string): string {
    const v = process.env[name];
    if (!v) throw new Error(`Missing required env var: ${name}`);
    return v;
}

function optional(name: string): string | undefined {
    const v = process.env[name];
    return v && v.length > 0 ? v : undefined;
}

export const env = {
    operatorPrivateKey: required("OPERATOR_PRIVATE_KEY") as `0x${string}`,
    baseRpcUrl: required("BASE_RPC_URL"),
    vaultAddress: required("VAULT_ADDRESS") as `0x${string}`,
    veniceApiKey: required("VENICE_API_KEY"),
    surplusBaseUrl: required("SURPLUS_BASE_URL").replace(/\/$/, ""),
    // INITIAL multiplier used at offer CREATION (register-seller.ts → createOffer). The pricer
    // (pricer.ts) takes over after offers exist and is the sole authority on ongoing price — it
    // writes absolute price_input_per_1m / price_output_per_1m fields directly. register-seller
    // no longer reconciles drift on cost_multiplier, so don't expect tweaks here to retroactively
    // re-price existing offers.
    costMultiplier: Number(optional("COST_MULTIPLIER") ?? "0.5"),
    capDailyUsd: optional("CAP_DAILY_USD") ? Number(optional("CAP_DAILY_USD")) : undefined,
    capWeeklyUsd: optional("CAP_WEEKLY_USD") ? Number(optional("CAP_WEEKLY_USD")) : undefined,
    capMonthlyUsd: optional("CAP_MONTHLY_USD") ? Number(optional("CAP_MONTHLY_USD")) : undefined,
    harvestMinUsdc: BigInt(optional("HARVEST_MIN_USDC") ?? "10000000"),
    // Pricer knobs — see pricer.ts for semantics.
    pricerUndercutFrac: Number(optional("PRICER_UNDERCUT_FRAC") ?? "0.05"),
    // Hard floor as a fraction of direct (Venice's posted price). Defense-in-depth
    // even if the reference-percentile calc is somehow manipulated. Default raised
    // 0.05 → 0.25 in v0.0.1 (post-attack-vector analysis — see pricer.ts header).
    pricerMinMultiplierFrac: Number(optional("PRICER_MIN_MULTIPLIER_FRAC") ?? "0.25"),
    pricerChurnFrac: Number(optional("PRICER_CHURN_FRAC") ?? "0.02"),
    // Percentile of healthy+available competitors to undercut. 0.25 = "be cheaper
    // than the 25th-percentile healthy seller." Higher = less aggressive / more
    // robust to sybil attacks; lower = more aggressive / more poisonable. Range
    // (0, 1]. P25 default is calibrated against observed Surplus markets.
    pricerReferencePercentile: Number(optional("PRICER_REFERENCE_PERCENTILE") ?? "0.25"),
};

export const VENICE_BASE_URL = "https://api.venice.ai/api/v1";
