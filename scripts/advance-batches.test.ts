import { test } from "node:test";
import assert from "node:assert/strict";
import { type BatchState, fmtDuration, planAdvance } from "./lib/batch-advance.js";

const DAY = 86400;

/** Build a batch state with sane defaults; override only what a case cares about. */
function batch(id: number, o: Partial<BatchState> = {}): BatchState {
    return {
        batchId: id,
        totalAssets: 1_000n,
        openedAt: 0,
        flushedAt: 0,
        cooldownEnd: 0,
        drained: false,
        ...o,
    };
}

function mapOf(...bs: BatchState[]): Map<number, BatchState> {
    return new Map(bs.map((b) => [b.batchId, b]));
}

// 1. Open batch whose min-open window hasn't elapsed → no flush, no drain.
test("not-yet-flushable: open window still running", () => {
    const now = 1_000_000;
    const plan = planAdvance({
        currentBatch: 0,
        minBatchOpenSecs: DAY,
        nowSec: now,
        batches: mapOf(batch(0, { openedAt: now - 100, totalAssets: 5n })),
    });
    assert.equal(plan.flush, null);
    assert.match(plan.flushWait ?? "", /open window ends/);
    assert.deepEqual(plan.drains, []);
});

// 2. Open batch with pending requests, window elapsed, no predecessor → flush it.
test("flushable: window elapsed on first batch", () => {
    const now = 1_000_000;
    const plan = planAdvance({
        currentBatch: 0,
        minBatchOpenSecs: DAY,
        nowSec: now,
        batches: mapOf(batch(0, { openedAt: now - DAY - 1 })),
    });
    assert.deepEqual(plan.flush, { batchId: 0 });
    assert.deepEqual(plan.drains, []);
});

// 3. Flush is blocked while the previous batch is still undrained (and that
//    previous batch — past cooldown — is the one we drain this tick instead).
test("prev-not-drained blocks flush, drains the predecessor", () => {
    const now = 2_000_000;
    const plan = planAdvance({
        currentBatch: 1,
        minBatchOpenSecs: DAY,
        nowSec: now,
        batches: mapOf(
            batch(0, { openedAt: now - 3 * DAY, flushedAt: now - 2 * DAY, cooldownEnd: now - DAY, drained: false }),
            batch(1, { openedAt: now - DAY - 1, flushedAt: 0 }),
        ),
    });
    assert.equal(plan.flush, null);
    assert.match(plan.flushWait ?? "", /not yet drained/);
    assert.deepEqual(plan.drains, [0]);
});

// 4. Flushed batch still inside its cooldown → no drain, logged as cooling.
test("in-cooldown: flushed but not yet drainable", () => {
    const now = 1_000_000;
    const plan = planAdvance({
        currentBatch: 2,
        minBatchOpenSecs: DAY,
        nowSec: now,
        batches: mapOf(
            batch(1, { flushedAt: now - 1000, cooldownEnd: now + DAY, drained: false }),
            batch(2, { openedAt: 0 }), // open batch, no requests
        ),
    });
    assert.equal(plan.flush, null);
    assert.deepEqual(plan.drains, []);
    assert.equal(plan.drainWaits.length, 1);
    assert.match(plan.drainWaits[0], /cooling/);
});

// 5. Flushed batch whose cooldown elapsed → drain it.
test("cooldown-elapsed: drain the flushed batch", () => {
    const now = 1_000_000;
    const plan = planAdvance({
        currentBatch: 2,
        minBatchOpenSecs: DAY,
        nowSec: now,
        batches: mapOf(
            batch(1, { flushedAt: now - 2 * DAY, cooldownEnd: now - 10, drained: false }),
            batch(2, { openedAt: 0 }),
        ),
    });
    assert.deepEqual(plan.drains, [1]);
});

// 6. An already-drained batch is never re-drained.
test("already-drained: skipped", () => {
    const now = 1_000_000;
    const plan = planAdvance({
        currentBatch: 2,
        minBatchOpenSecs: DAY,
        nowSec: now,
        batches: mapOf(
            batch(1, { flushedAt: now - 2 * DAY, cooldownEnd: now - DAY, drained: true }),
            batch(2, { openedAt: 0 }),
        ),
    });
    assert.deepEqual(plan.drains, []);
    assert.equal(plan.flush, null);
});

// 7. Open batch with no pending requests (openedAt == 0) → nothing to do.
test("empty batch: nothing to do", () => {
    const now = 1_000_000;
    const plan = planAdvance({
        currentBatch: 0,
        minBatchOpenSecs: DAY,
        nowSec: now,
        batches: mapOf(batch(0, { openedAt: 0 })),
    });
    assert.equal(plan.flush, null);
    assert.match(plan.flushWait ?? "", /no pending requests/);
    assert.deepEqual(plan.drains, []);
});

// 8. Steady state: predecessor drained → flush the next batch; nothing to drain.
test("flush proceeds once predecessor is drained", () => {
    const now = 3_000_000;
    const plan = planAdvance({
        currentBatch: 1,
        minBatchOpenSecs: DAY,
        nowSec: now,
        batches: mapOf(
            batch(0, { flushedAt: now - 3 * DAY, cooldownEnd: now - 2 * DAY, drained: true }),
            batch(1, { openedAt: now - DAY - 1, flushedAt: 0 }),
        ),
    });
    assert.deepEqual(plan.flush, { batchId: 1 });
    assert.deepEqual(plan.drains, []);
});

// 9. Multiple undrained-past-cooldown batches drain oldest-first (defensive —
//    the contract invariant normally prevents >1, but the planner must be robust).
test("multiple drainable batches: oldest first", () => {
    const now = 5_000_000;
    const plan = planAdvance({
        currentBatch: 3,
        minBatchOpenSecs: DAY,
        nowSec: now,
        batches: mapOf(
            batch(1, { flushedAt: now - 3 * DAY, cooldownEnd: now - 2 * DAY, drained: false }),
            batch(2, { flushedAt: now - 2 * DAY, cooldownEnd: now - DAY, drained: false }),
            batch(3, { openedAt: 0 }),
        ),
    });
    assert.deepEqual(plan.drains, [1, 2]);
});

// 10. Conservative: if the predecessor isn't in our read window, decline to flush
//     rather than risk a PreviousBatchNotDrained revert.
test("predecessor outside read window: flush declined", () => {
    const now = 1_000_000;
    const plan = planAdvance({
        currentBatch: 5,
        minBatchOpenSecs: DAY,
        nowSec: now,
        batches: mapOf(batch(5, { openedAt: now - DAY - 1, flushedAt: 0 })),
    });
    assert.equal(plan.flush, null);
    assert.match(plan.flushWait ?? "", /not yet drained/);
});

test("fmtDuration formats hours/minutes/seconds", () => {
    assert.equal(fmtDuration(0), "0s");
    assert.equal(fmtDuration(-5), "0s");
    assert.equal(fmtDuration(45), "45s");
    assert.equal(fmtDuration(125), "2m 5s");
    assert.equal(fmtDuration(3 * 3600 + 4 * 60), "3h 4m");
});
