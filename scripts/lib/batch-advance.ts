/**
 * Pure decision core for the redemption-pipeline advancer.
 *
 * Kept free of any I/O (no viem, no env) so the flush/drain logic can be
 * unit-tested deterministically. `advance-batches.ts` wraps this with the
 * on-chain reads + writes.
 *
 * Redemption lifecycle on DiemVault:
 *   requestRedeem → flush (starts Venice cooldown) → unstakeBatch (drain, once
 *   cooldown elapsed) → claimRedeem.
 *
 * Contract invariant that shapes this logic: flush() reverts unless the PREVIOUS
 * batch is already drained (DiemVault.flush: `PreviousBatchNotDrained`). So at
 * most one batch is ever flushed-but-undrained at a time, and flush/drain of
 * adjacent batches naturally serialize across ticks.
 */

export type BatchState = {
    batchId: number;
    totalAssets: bigint;
    openedAt: number;
    flushedAt: number;
    cooldownEnd: number;
    drained: boolean;
};

export type AdvancePlan = {
    /** The open batch to flush this tick, or null if none is ready. */
    flush: { batchId: number } | null;
    /** Human-readable reason we are NOT flushing (for logs); null if we are. */
    flushWait: string | null;
    /** Flushed-but-undrained batches whose cooldown has elapsed, oldest first. */
    drains: number[];
    /** Log lines for flushed batches still cooling (not yet drainable). */
    drainWaits: string[];
};

/** Format a positive duration in seconds as a compact "Xh Ym" / "Ym Ns" / "Ns". */
export function fmtDuration(secs: number): string {
    if (secs <= 0) return "0s";
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    const s = Math.floor(secs % 60);
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m ${s}s`;
    return `${s}s`;
}

/**
 * Decide what to flush/drain given the current pipeline state. Pure — no I/O.
 *
 * @param currentBatch     vault.currentBatch() — the open (unflushed) batch id.
 * @param minBatchOpenSecs vault.minBatchOpenSecs() — min seconds a batch stays open.
 * @param nowSec           chain timestamp (use block.timestamp, not Date.now()).
 * @param batches          known batch states keyed by id; should include
 *                         currentBatch and a small window of prior batches so the
 *                         previous-drained check and drain scan can see them.
 */
export function planAdvance(args: {
    currentBatch: number;
    minBatchOpenSecs: number;
    nowSec: number;
    batches: ReadonlyMap<number, BatchState>;
}): AdvancePlan {
    const { currentBatch, minBatchOpenSecs, nowSec, batches } = args;

    // ── FLUSH: only ever the currently-open batch ───────────────────────────
    let flush: { batchId: number } | null = null;
    let flushWait: string | null = null;

    const open = batches.get(currentBatch);
    if (!open || open.openedAt === 0) {
        flushWait = `batch #${currentBatch} has no pending requests`;
    } else if (open.flushedAt !== 0) {
        // flush() increments currentBatch, so the open batch should never already
        // be flushed — guard defensively rather than mis-flush.
        flushWait = `batch #${currentBatch} already flushed`;
    } else {
        const openUntil = open.openedAt + minBatchOpenSecs;
        const prev = currentBatch > 0 ? batches.get(currentBatch - 1) : undefined;
        // currentBatch 0 has no predecessor; otherwise the predecessor must be
        // drained (and must be visible to us — if it's outside our read window we
        // conservatively decline to flush rather than risk a revert).
        const prevDrained = currentBatch === 0 ? true : prev?.drained ?? false;

        if (nowSec < openUntil) {
            flushWait = `batch #${currentBatch} open window ends in ${fmtDuration(openUntil - nowSec)}`;
        } else if (!prevDrained) {
            flushWait =
                `batch #${currentBatch} blocked — previous batch #${currentBatch - 1} not yet drained`;
        } else {
            flush = { batchId: currentBatch };
        }
    }

    // ── DRAIN: flushed-but-undrained batches whose cooldown has elapsed ──────
    const drains: number[] = [];
    const drainWaits: string[] = [];
    const ids = [...batches.keys()]
        .filter((id) => id !== currentBatch) // the open batch is never flushed
        .sort((a, b) => a - b); // oldest first
    for (const id of ids) {
        const b = batches.get(id)!;
        if (b.flushedAt === 0 || b.drained) continue;
        if (nowSec >= b.cooldownEnd) {
            drains.push(id);
        } else {
            drainWaits.push(`batch #${id} cooling — ${fmtDuration(b.cooldownEnd - nowSec)} left`);
        }
    }

    return { flush, flushWait, drains, drainWaits };
}
