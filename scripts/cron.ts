/**
 * Long-running cron service for cache.'s operational tasks.
 *
 * - Harvests vault's pending USDC every 30 min.
 * - Advances the redemption pipeline (flush + drain) every 30 min so depositors
 *   only ever request + withdraw — protocol plumbing is automated here.
 * - Watchdog: monitor-batches hourly as an INDEPENDENT check on the advance
 *   path (different code path; drains are idempotent, alerts on stuck batches).
 * - Reconciles Surplus seller offers every Sunday at 08:00 UTC.
 * - Repriceses Surplus seller offers every hour (dynamic undercut).
 *
 * Designed to run on Railway as a single always-on service. Each scheduled
 * tick spawns the underlying script (`harvest.ts` / `register-seller.ts` /
 * `pricer.ts`) as a child process so they remain runnable standalone too —
 * and so a crash in one run doesn't take the whole scheduler down.
 *
 * HARVEST PATH (Sprint 2): by default the harvest tick runs `relay-harvest.ts`
 * (relays the keeper batch through the PUBLIC 1Shot relayer — gas paid in USDC,
 * no operator EOA broadcast) instead of the direct-signed `harvest.ts`. The
 * public relayer needs no API key, so this is ON BY DEFAULT; set ONESHOT_DISABLE=1
 * to force the direct-signed path. relay-harvest itself falls back to harvest.ts
 * when ONESHOT_DISABLE=1, so the two layers agree. (relay-harvest signs its
 * delegation locally with OPERATOR_PRIVATE_KEY — already present in this service.)
 *
 * Env validation happens lazily inside each script. If env is missing,
 * the spawn will exit non-zero but the cron daemon stays alive — Railway
 * doesn't restart-loop a broken config and the operator can fix env vars
 * in the dashboard without redeploying.
 */
import cron from "node-cron";
import {spawn} from "child_process";
import {dirname, join} from "path";
import {fileURLToPath} from "url";
import {startStatsServer} from "./lib/stats-server.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

function run(scriptName: string, extraEnv: NodeJS.ProcessEnv = {}): Promise<void> {
    return new Promise((resolve) => {
        const stamp = new Date().toISOString();
        console.log(`\n[${stamp}] ▶ ${scriptName}`);
        const child = spawn("npx", ["tsx", join(__dirname, scriptName)], {
            stdio: "inherit",
            env: {...process.env, ...extraEnv},
        });
        const t0 = Date.now();
        child.on("exit", (code) => {
            const dur = ((Date.now() - t0) / 1000).toFixed(1);
            const tag = code === 0 ? "✓" : "✗";
            console.log(`[${new Date().toISOString()}] ${tag} ${scriptName} exit=${code} (${dur}s)\n`);
            resolve();
        });
    });
}

// ─── Schedules ───────────────────────────────────────────────────────────
// node-cron defaults to local timezone; we explicitly pin to UTC so the
// schedule matches what you'd expect from cron in a production server.

const HARVEST_SCHEDULE = process.env.HARVEST_SCHEDULE || "*/30 * * * *";
// Off-zero from the harvest tick so the two on-chain writers don't contend for
// the operator nonce at the same instant.
const ADVANCE_SCHEDULE = process.env.ADVANCE_SCHEDULE || "15,45 * * * *";
// Daily (was weekly): the offer set should track Venice's model catalog within
// a day, not a week — new models are listed as soon as Surplus can discover
// them. Safe at this cadence since seller keys now self-expire after 1h (the
// 25-key cap that used to jam every auth can't refill).
const RECONCILE_SCHEDULE = process.env.RECONCILE_SCHEDULE || "0 8 * * *";
// Off-zero per system convention so it doesn't pile onto the top-of-hour cron storm.
const PRICER_SCHEDULE = process.env.PRICER_SCHEDULE || "7 * * * *";

// Env-gated harvest path: the PUBLIC 1Shot relayer (gas in USDC, no operator
// broadcast) by default, else the direct-signed harvest when ONESHOT_DISABLE=1.
const harvestScript = process.env.ONESHOT_DISABLE === "1" ? "harvest.ts" : "relay-harvest.ts";

// Independent stuck-batch watchdog — different code path from advance-batches;
// its drain attempts are idempotent (reverts caught) and it Discord-alerts if a
// batch sits undrained past cooldown, i.e. if the advance path itself is broken.
const WATCHDOG_SCHEDULE = process.env.WATCHDOG_SCHEDULE || "40 * * * *";
// Failed-settlement monitor: alerts when any offer's fills stop settling
// (Venice quota exhausted mid-sale, bad key, Venice down). The signal that
// matters once real buyers arrive.
const SETTLEMENTS_SCHEDULE = process.env.SETTLEMENTS_SCHEDULE || "23 * * * *";

cron.schedule(HARVEST_SCHEDULE, () => run(harvestScript), {timezone: "UTC"});
// advance-batches defaults to DRY-RUN; the cron enables live execution explicitly.
cron.schedule(ADVANCE_SCHEDULE, () => run("advance-batches.ts", {ADVANCE_EXECUTE: "1"}), {timezone: "UTC"});
cron.schedule(WATCHDOG_SCHEDULE, () => run("monitor-batches.ts"), {timezone: "UTC"});
cron.schedule(SETTLEMENTS_SCHEDULE, () => run("monitor-settlements.ts"), {timezone: "UTC"});
cron.schedule(RECONCILE_SCHEDULE, () => run("register-seller.ts"), {timezone: "UTC"});
cron.schedule(PRICER_SCHEDULE, () => run("pricer.ts"), {timezone: "UTC"});

console.log(
    `cache. cron started.\n` +
    `  harvest:     ${HARVEST_SCHEDULE} (UTC) via ${harvestScript}\n` +
    `  advance:     ${ADVANCE_SCHEDULE} (UTC) — flush + drain (live)\n` +
    `  watchdog:    ${WATCHDOG_SCHEDULE} (UTC) — stuck-batch monitor\n` +
    `  settlements: ${SETTLEMENTS_SCHEDULE} (UTC) — failed-settlement monitor\n` +
    `  reconcile:   ${RECONCILE_SCHEDULE} (UTC) — daily offer/model reconcile\n` +
    `  pricer:      ${PRICER_SCHEDULE} (UTC)\n` +
    `pid=${process.pid} node=${process.version}\n`,
);

// Stats feed server — serves the dashboard's /stats.json (+ /health) from this
// long-lived process, reading the .stats/ files the pricer ticks write.
// Best-effort (mirrors cache-antseed-node's health endpoint): any listener
// failure logs a warning and must never take the schedulers down.
try {
    startStatsServer();
} catch (e) {
    console.warn(`⚠ stats server failed to start (non-fatal): ${(e as Error).message}`);
}

// Optional: run harvest once on boot so a deploy / restart triggers a check
// rather than waiting up to 30 min for the next tick. Set BOOT_HARVEST=false
// to skip.
if (process.env.BOOT_HARVEST !== "false") {
    console.log("Running boot harvest check...");
    run(harvestScript);
}

// Same on-boot behavior for the redemption pipeline: a deploy/restart should
// immediately rescue any batch that went flush-ready or drain-ready while the
// service was down, not wait up to 30 min. Set BOOT_ADVANCE=false to skip.
if (process.env.BOOT_ADVANCE !== "false") {
    console.log("Running boot batch-advance check...");
    run("advance-batches.ts", {ADVANCE_EXECUTE: "1"});
}

// Keep the process alive (cron does this implicitly, but being explicit
// makes the intent obvious in logs).
process.on("SIGTERM", () => {
    console.log("SIGTERM received, exiting cleanly.");
    process.exit(0);
});
