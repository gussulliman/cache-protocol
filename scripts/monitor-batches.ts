/**
 * Stuck-batch monitor — run every 30 minutes via cron.
 *
 * Redemption lifecycle on DiemVault (see contracts/src/DiemVault.sol):
 *   requestRedeem → flush (emits BatchFlushed, starts DIEM cooldown) →
 *   unstakeBatch (emits BatchDrained, once cooldown elapsed) → claimRedeem.
 *
 * A batch is "stuck" if it has been flushed (DIEM is in Venice's cooldown) but
 * the cooldown has elapsed and nobody has called unstakeBatch(). This leaves
 * depositors' DIEM in limbo — they can't claimRedeem until unstakeBatch is called.
 *
 * This script:
 *   1. Fetches BatchFlushed events (each carries the batch's cooldownEnd)
 *   2. Drops batches already settled via BatchDrained
 *   3. Calls unstakeBatch(batchId) for any whose cooldown has elapsed (permissionless)
 *   4. Alerts via Discord webhook if any batch has been stuck for > STUCK_ALERT_HOURS
 *
 * Permissionless path: unstakeBatch(batchId) requires no auth, anyone can call.
 * This script will call it automatically, keeping the redemption queue healthy.
 *
 * Run:  npm run monitor-batches
 */
import {parseAbi} from "viem";
import {env} from "./lib/env.js";
import {publicClient, walletClient} from "./lib/viem.js";

const STUCK_ALERT_HOURS = 2; // Alert if stuck longer than this after cooldown

// Base produces ~2s blocks; bound the event scan to a recent window.
const MAX_LOOKBACK_BLOCKS = 500_000n; // ~11.5 days at 2s/block

const vaultAbi = parseAbi([
    "function currentBatch() external view returns (uint32)",
    "function unstakeBatch(uint32 batchId) external",
    "event BatchFlushed(uint32 indexed batchId, uint256 totalAssets, uint64 cooldownEnd)",
    "event BatchDrained(uint32 indexed batchId, uint256 totalAssets)",
]);

type StuckBatch = {
    batchId: number;
    cooldownEnd: number;
    hoursOverdue: number;
};

async function postAlert(stuckBatches: StuckBatch[]): Promise<void> {
    const webhook = process.env.STUCK_BATCH_DISCORD_WEBHOOK ?? process.env.HARVEST_DISCORD_WEBHOOK;
    if (!webhook || stuckBatches.length === 0) return;
    const lines = stuckBatches.map(
        (b) =>
            `Batch #${b.batchId} — cooldown ended ${new Date(b.cooldownEnd * 1000).toISOString()}, `
                + `${b.hoursOverdue.toFixed(1)}h overdue`,
    );
    const body = {
        embeds: [
            {
                title: "⚠️ Stuck redemption batch(es)",
                color: 0xef4444,
                description: lines.join("\n"),
                footer: {text: "monitor-batches.ts auto-alert"},
            },
        ],
    };
    try {
        await fetch(webhook, {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify(body),
        });
    } catch {
        /* non-fatal */
    }
}

async function main() {
    console.log(`Batch monitor @ ${new Date().toISOString()}`);

    const currentBatch = await publicClient.readContract({
        address: env.vaultAddress,
        abi: vaultAbi,
        functionName: "currentBatch",
    });

    console.log(`  currentBatch: #${currentBatch}`);

    if (currentBatch === 0) {
        console.log("  no batches flushed yet");
        return;
    }

    const toBlock = await publicClient.getBlockNumber();
    const fromBlock = toBlock > MAX_LOOKBACK_BLOCKS ? toBlock - MAX_LOOKBACK_BLOCKS : 0n;

    const flushedLogs = await publicClient.getContractEvents({
        address: env.vaultAddress,
        abi: vaultAbi,
        eventName: "BatchFlushed",
        fromBlock,
        toBlock,
    });

    const drainedLogs = await publicClient.getContractEvents({
        address: env.vaultAddress,
        abi: vaultAbi,
        eventName: "BatchDrained",
        fromBlock,
        toBlock,
    });

    const drainedBatchIds = new Set(drainedLogs.map((l) => l.args.batchId));
    const nowSec = Math.floor(Date.now() / 1000);
    const stuckBatches: StuckBatch[] = [];

    for (const log of flushedLogs) {
        const batchId = log.args.batchId;
        const cooldownEnd = log.args.cooldownEnd;
        if (batchId === undefined || cooldownEnd === undefined) continue;
        if (drainedBatchIds.has(batchId)) continue; // already drained

        const cooldownEndSec = Number(cooldownEnd);

        if (nowSec < cooldownEndSec) {
            // Still in cooldown — not stuck yet
            const remaining = cooldownEndSec - nowSec;
            console.log(`  batch #${batchId} — in cooldown, ${(remaining / 3600).toFixed(1)}h remaining`);
            continue;
        }

        const hoursOverdue = (nowSec - cooldownEndSec) / 3600;
        console.log(`  batch #${batchId} — cooldown expired ${hoursOverdue.toFixed(1)}h ago — calling unstakeBatch`);

        // Try to unstake (permissionless)
        try {
            const hash = await walletClient.writeContract({
                address: env.vaultAddress,
                abi: vaultAbi,
                functionName: "unstakeBatch",
                args: [batchId],
            });
            console.log(`    ✓ unstakeBatch(${batchId}) → ${hash}`);
        } catch (e) {
            console.error(`    ✗ unstakeBatch(${batchId}) failed: ${(e as Error).message}`);
        }

        if (hoursOverdue > STUCK_ALERT_HOURS) {
            stuckBatches.push({batchId, cooldownEnd: cooldownEndSec, hoursOverdue});
        }
    }

    if (stuckBatches.length > 0) {
        console.log(`\n⚠ ${stuckBatches.length} batch(es) were overdue — Discord alert sent`);
        await postAlert(stuckBatches);
    } else {
        console.log("  ✓ all batches healthy");
    }
}

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
