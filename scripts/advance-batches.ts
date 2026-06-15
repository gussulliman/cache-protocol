/**
 * Autonomous redemption-pipeline advancer — run every 30 min on the cron.
 *
 * Drives the async redemption lifecycle so depositors never have to touch
 * protocol plumbing. Each tick it:
 *   1. FLUSH — if the open batch has pending requests, its open-window has
 *      elapsed, and the previous batch is drained → call flush() (starts the
 *      Venice cooldown).
 *   2. DRAIN — for any flushed batch whose cooldown has elapsed → call
 *      unstakeBatch() (pulls DIEM out of Venice, marks it claimable).
 * Users then only ever call requestRedeem (burn) and claimRedeem (withdraw).
 *
 * Both flush() and unstakeBatch() are permissionless — the operator EOA signs
 * only because it holds gas, not because it needs a role.
 *
 * SAFETY — DRY-RUN by default. Sends real txs ONLY when `ADVANCE_EXECUTE=1` or
 * `--execute` is passed. Without that flag it logs what it WOULD do and sends
 * nothing, so it's safe to run anywhere. The cron (scripts/cron.ts) sets the
 * flag in production.
 *
 * Idempotent + crash-safe: re-reads state every tick; reverts are caught and
 * logged, never crash the caller. Supersedes monitor-batches.ts for the drain
 * step (and adds the flush step it lacked).
 *
 * Run (read-only):  npm run advance-batches
 * Run (live):       npm run advance-batches -- --execute   (or ADVANCE_EXECUTE=1)
 */
import { formatUnits, parseAbi } from "viem";
import { fileURLToPath } from "url";
import { env } from "./lib/env.js";
import { publicClient, walletClient } from "./lib/viem.js";
import { type BatchState, fmtDuration, planAdvance } from "./lib/batch-advance.js";

/** Write-gate: default DRY-RUN; only sends txs when explicitly enabled. */
const EXECUTE = process.env.ADVANCE_EXECUTE === "1" || process.argv.includes("--execute");

/**
 * How many recent batch ids to read for drain candidates. The flush-requires-
 * previous-drained invariant means only currentBatch-1 can be undrained, but a
 * small window is cheap insurance against any historical straggler.
 */
const DRAIN_SCAN_WINDOW = 10;

const vaultAbi = parseAbi([
    "function currentBatch() view returns (uint32)",
    "function minBatchOpenSecs() view returns (uint64)",
    "function batches(uint32) view returns (uint256 totalAssets, uint64 openedAt, uint64 flushedAt, uint64 cooldownEnd, bool drained)",
    "function flush() external",
    "function unstakeBatch(uint32 batchId) external",
]);

type ActionLog = { kind: "flushed" | "drained"; batchId: number; assets: bigint; txHash: `0x${string}` };

async function postWebhook(actions: ActionLog[]): Promise<void> {
    const webhook = process.env.BATCH_DISCORD_WEBHOOK ?? process.env.HARVEST_DISCORD_WEBHOOK;
    if (!webhook || actions.length === 0) return;
    const lines = actions.map(
        (a) =>
            `${a.kind === "flushed" ? "🫗 Flushed" : "💧 Drained"} batch #${a.batchId} — `
            + `${formatUnits(a.assets, 18).slice(0, 12)} DIEM `
            + `([tx](https://basescan.org/tx/${a.txHash}))`,
    );
    const body = {
        embeds: [
            {
                title: "🔁 Redemption pipeline advanced",
                color: 0x6366f1,
                description: lines.join("\n"),
                footer: { text: "advance-batches.ts" },
            },
        ],
    };
    try {
        const res = await fetch(webhook, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        });
        if (!res.ok) console.warn(`Discord webhook failed: ${res.status}`);
    } catch (e) {
        console.warn(`Discord webhook error: ${(e as Error).message}`);
    }
}

async function readBatch(batchId: number): Promise<BatchState> {
    const r = (await publicClient.readContract({
        address: env.vaultAddress,
        abi: vaultAbi,
        functionName: "batches",
        args: [batchId],
    })) as readonly [bigint, bigint, bigint, bigint, boolean];
    return {
        batchId,
        totalAssets: r[0],
        openedAt: Number(r[1]),
        flushedAt: Number(r[2]),
        cooldownEnd: Number(r[3]),
        drained: r[4],
    };
}

async function main() {
    console.log(
        `advance-batches @ ${new Date().toISOString()} — ${EXECUTE ? "EXECUTE (live)" : "DRY-RUN (read-only)"}`,
    );

    const [currentBatchRaw, minOpenRaw, latestBlock] = await Promise.all([
        publicClient.readContract({ address: env.vaultAddress, abi: vaultAbi, functionName: "currentBatch" }),
        publicClient.readContract({ address: env.vaultAddress, abi: vaultAbi, functionName: "minBatchOpenSecs" }),
        publicClient.getBlock(),
    ]);
    const currentBatch = Number(currentBatchRaw);
    const minBatchOpenSecs = Number(minOpenRaw);
    const nowSec = Number(latestBlock.timestamp); // chain time, not Date.now() — avoids skew

    console.log(`  currentBatch=#${currentBatch} minBatchOpenSecs=${minBatchOpenSecs} now=${nowSec}`);

    // Read currentBatch + a window of prior batches (covers the previous-drained
    // check and drain candidates) in one parallel batch of reads.
    const lo = Math.max(0, currentBatch - DRAIN_SCAN_WINDOW);
    const ids: number[] = [];
    for (let i = lo; i <= currentBatch; i++) ids.push(i);
    const states = await Promise.all(ids.map(readBatch));
    const batches = new Map<number, BatchState>(states.map((s) => [s.batchId, s]));

    const plan = planAdvance({ currentBatch, minBatchOpenSecs, nowSec, batches });

    // ── Log the plan ────────────────────────────────────────────────────────
    if (plan.flushWait) console.log(`  flush: skip — ${plan.flushWait}`);
    for (const w of plan.drainWaits) console.log(`  drain: skip — ${w}`);
    if (!plan.flush && plan.drains.length === 0) {
        console.log(`  ✓ nothing to do`);
    }

    const actions: ActionLog[] = [];

    // ── DRAIN first: draining the previous batch unblocks the next flush ─────
    for (const batchId of plan.drains) {
        const assets = batches.get(batchId)?.totalAssets ?? 0n;
        if (!EXECUTE) {
            console.log(`  drain: WOULD unstakeBatch(#${batchId}) — ${formatUnits(assets, 18).slice(0, 12)} DIEM`);
            continue;
        }
        try {
            const hash = await walletClient.writeContract({
                address: env.vaultAddress,
                abi: vaultAbi,
                functionName: "unstakeBatch",
                args: [batchId],
            });
            console.log(`  drain: ✓ unstakeBatch(#${batchId}) → ${hash}`);
            actions.push({ kind: "drained", batchId, assets, txHash: hash });
        } catch (e) {
            console.error(`  drain: ✗ unstakeBatch(#${batchId}) failed — ${(e as Error).message}`);
        }
    }

    // ── FLUSH the open batch ────────────────────────────────────────────────
    if (plan.flush) {
        const batchId = plan.flush.batchId;
        const assets = batches.get(batchId)?.totalAssets ?? 0n;
        if (!EXECUTE) {
            console.log(`  flush: WOULD flush(#${batchId}) — ${formatUnits(assets, 18).slice(0, 12)} DIEM`);
        } else {
            try {
                const hash = await walletClient.writeContract({
                    address: env.vaultAddress,
                    abi: vaultAbi,
                    functionName: "flush",
                });
                console.log(`  flush: ✓ flush(#${batchId}) → ${hash}`);
                actions.push({ kind: "flushed", batchId, assets, txHash: hash });
            } catch (e) {
                console.error(`  flush: ✗ flush(#${batchId}) failed — ${(e as Error).message}`);
            }
        }
    }

    if (actions.length > 0) await postWebhook(actions);
}

// Only auto-run when invoked directly (so tests can import the module without
// triggering network I/O). The pure decision logic lives in lib/batch-advance.ts.
const invokedDirectly = process.argv[1] === fileURLToPath(import.meta.url);
if (invokedDirectly) {
    main().catch((e) => {
        console.error(e);
        process.exit(1);
    });
}

export { main };
