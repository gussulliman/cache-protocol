/**
 * Observability stub — Datadog / Sentry / PostHog instrumentation.
 *
 * Currently stubs out the three main channels. To activate, install the relevant
 * package and fill in the env var. All functions are no-ops if unconfigured.
 *
 * Chosen tool: Datadog (via HTTP API — no SDK dependency required).
 * Rationale: Datadog has a generous free tier (5 hosts, 100M metrics/mo), covers
 * both scripts (APM + logs) and UI (browser metrics via RUM), and integrates
 * with Railway via env vars without changing the deployment topology.
 *
 * To activate:
 *   DATADOG_API_KEY=<your-key>  (set in Railway env + web Vercel env)
 *   DATADOG_SITE=datadoghq.com  (or datadoghq.eu for EU accounts)
 */

const DD_API_KEY = process.env.DATADOG_API_KEY;
const DD_SITE = process.env.DATADOG_SITE ?? "datadoghq.com";
const DD_HOST = "cache-scripts";

/** Emit a gauge metric to Datadog via HTTP API. No-op if DATADOG_API_KEY not set. */
export async function gauge(name: string, value: number, tags: string[] = []): Promise<void> {
    if (!DD_API_KEY) return;
    const body = {
        series: [
            {
                metric: `cache.${name}`,
                points: [[Math.floor(Date.now() / 1000), value]],
                type: 3, // gauge
                host: DD_HOST,
                tags,
            },
        ],
    };
    try {
        await fetch(`https://api.${DD_SITE}/api/v2/series`, {
            method: "POST",
            headers: {"Content-Type": "application/json", "DD-API-KEY": DD_API_KEY},
            body: JSON.stringify(body),
        });
    } catch {
        /* non-fatal — observability should never crash the main flow */
    }
}

/** Emit a log entry to Datadog Logs via HTTP API. No-op if unconfigured. */
export async function log(level: "info" | "warn" | "error", message: string, tags: string[] = []): Promise<void> {
    if (!DD_API_KEY) return;
    const entry = {
        ddsource: "cache-scripts",
        ddtags: tags.join(","),
        hostname: DD_HOST,
        service: "cache",
        level,
        message,
        timestamp: new Date().toISOString(),
    };
    try {
        await fetch(`https://http-intake.logs.${DD_SITE}/api/v2/logs`, {
            method: "POST",
            headers: {"Content-Type": "application/json", "DD-API-KEY": DD_API_KEY},
            body: JSON.stringify([entry]),
        });
    } catch {
        /* non-fatal */
    }
}

/**
 * Report a harvest event.
 * Call from harvest.ts after a successful harvest.
 */
export async function reportHarvest(usdcIn: bigint, diemOut: bigint, totalAssets: bigint): Promise<void> {
    await Promise.all([
        gauge("harvest.usdc_in", Number(usdcIn) / 1e6, ["channel:harvest"]),
        gauge("harvest.diem_out", Number(diemOut) / 1e18, ["channel:harvest"]),
        gauge("vault.total_assets_diem", Number(totalAssets) / 1e18, ["metric:tvl"]),
        log("info", `Harvest: $${(Number(usdcIn) / 1e6).toFixed(2)} USDC → ${(Number(diemOut) / 1e18).toFixed(4)} DIEM`),
    ]);
}

/**
 * Report a pricer tick.
 * Call from pricer.ts at the end of each run.
 */
export async function reportPricerTick(channel: string, patched: number, skipped: number, failed: number): Promise<void> {
    await Promise.all([
        gauge("pricer.patched", patched, [`channel:${channel}`]),
        gauge("pricer.skipped", skipped, [`channel:${channel}`]),
        gauge("pricer.failed", failed, [`channel:${channel}`]),
    ]);
}

/**
 * Report a stuck batch.
 * Call from monitor-batches.ts when a batch is overdue.
 */
export async function reportStuckBatch(batchId: bigint, hoursOverdue: number): Promise<void> {
    await Promise.all([
        gauge("batch.hours_overdue", hoursOverdue, [`batch:${batchId}`]),
        log("warn", `Batch #${batchId} stuck: ${hoursOverdue.toFixed(1)}h overdue`),
    ]);
}
