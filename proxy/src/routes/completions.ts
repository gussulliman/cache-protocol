/**
 * POST /v1/chat/completions — Venice mirror (spec §4).
 *
 * Mirrors Venice's /chat/completions: same body, same response shape.
 * Auth is a bearer cache_sk_ token (NO signature).
 *
 * Flow:
 *   1. Resolve bearer token → depositor (reject revoked/unknown)
 *   2. Reject streaming (stream: true) with 501 — see STREAMING NOTE (FIX-3)
 *   3. Compute the depositor's current-epoch quota from the epoch-snapshot
 *      vDIEM share × the vault's daily allowance
 *   4. Pre-flight estimate this request's cost
 *   5. ATOMICALLY reserve the estimate against quota (FIX-1). If it would
 *      exceed quota → 402 with the depositor's current state.
 *   6. Forward to Venice with the vault key (or offline stub if none)
 *   7. Reconcile the reserved estimate with the ACTUAL cost + write the audit
 *      row, in one transaction (FIX-2 / FIX-4)
 *   8. Return Venice's response verbatim (JSON). Flag x-cache-quota-lockout
 *      when the settled cost pushed the depositor past quota.
 *
 * STREAMING NOTE (FIX-3): streaming inference is NOT supported in cache. v0.
 * The cost of a completion lives in its trailing usage block, so honest
 * metering requires buffering the upstream SSE to its end before billing —
 * which v0 does not implement. Rather than fake-stream a non-streaming result,
 * v0 rejects `stream: true` with a 501. v0.1 will add real streaming.
 */

import { Hono } from 'hono';
import type { AppDeps } from '../lib/context.js';
import { hashApiKey, parseBearer, newRequestId } from '../lib/crypto.js';
import { callVenice, estimateCostUsd } from '../lib/venice.js';
import { buildQuotaState, epochIdFor, usdToMicro, microToUsd } from '../lib/quota.js';

export function createCompletionsRoutes(deps: AppDeps): Hono {
  const app = new Hono();
  const { cfg, ledger, vault } = deps;

  app.post('/v1/chat/completions', async (c) => {
    const token = parseBearer(c.req.header('authorization'));
    if (!token) return c.json({ error: 'missing bearer token' }, 401);

    const depositor = ledger.resolveDepositor(hashApiKey(token));
    if (!depositor) return c.json({ error: 'invalid or revoked API key' }, 401);

    let body: any;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'invalid JSON body' }, 400);
    }
    if (!body?.model || !Array.isArray(body?.messages)) {
      return c.json({ error: 'model and messages are required' }, 400);
    }

    // FIX-3: streaming is not supported in cache. v0. Reject at the boundary
    // instead of pretending to stream a non-streaming result.
    if (body.stream === true) {
      return c.json(
        {
          error: 'streaming not supported in cache. v0',
          message: 'Set `stream: false` and retry. Streaming is planned for v0.1.',
        },
        501,
      );
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const epochId = epochIdFor(nowSec);

    // Quota from the epoch snapshot.
    let balance: bigint;
    let totalSupply: bigint;
    let allowanceUsd: number;
    try {
      const snapshotBlock = await vault.blockAtEpochStart(epochId);
      balance = await vault.vDiemBalance(depositor, snapshotBlock);
      totalSupply = await vault.totalVDiemSupply(snapshotBlock);
      allowanceUsd = await vault.vaultAllowanceForEpoch(epochId);
    } catch (e: any) {
      return c.json({ error: `on-chain read failed: ${e?.message ?? e}` }, 502);
    }

    const consumedUsd = microToUsd(ledger.consumedMicro(depositor, epochId));
    const quota = buildQuotaState({
      depositorAddress: depositor,
      epochId,
      vDiemBalanceAtEpoch: balance,
      totalVDiemSupplyAtEpoch: totalSupply,
      vaultAllowanceUsd: allowanceUsd,
      consumedUsd,
    });

    const estimate = estimateCostUsd(body);
    const estimateMicro = BigInt(usdToMicro(estimate));
    const quotaMicro = BigInt(usdToMicro(quota.quotaUsd));

    // FIX-1: atomically reserve the estimate BEFORE forwarding. Two concurrent
    // requests can no longer both pass the check and both bill.
    const reserved = ledger.tryReserveQuota({
      depositor,
      epochId,
      estimateMicro,
      quotaMicro,
      vDiemBalanceWei: balance,
    });
    if (!reserved.ok) {
      return c.json(
        {
          error: 'quota exceeded',
          quota: quota.quotaUsd,
          used: microToUsd(reserved.consumedBefore),
          request_cost: estimate,
          remaining: Math.max(0, quota.quotaUsd - microToUsd(reserved.consumedBefore)),
        },
        402,
      );
    }

    // Forward (or offline stub). Never makes a real call without a Venice key.
    const result = await callVenice(cfg, body);
    if (result.status >= 400) {
      // Upstream error — release the reservation so the depositor isn't charged
      // for a failed call, and do NOT write a billable audit row.
      ledger.settleActualCost({
        depositor,
        epochId,
        estimateMicro,
        actualMicro: 0n,
        quotaMicro,
      });
      return c.json(result.payload ?? { error: 'upstream error' }, result.status as any);
    }

    // FIX-2 / FIX-4: reconcile the reserved estimate with the actual cost and
    // write the audit row in the SAME transaction.
    const actualMicro = BigInt(usdToMicro(result.costUsd));
    const settle = ledger.settleActualCost({
      depositor,
      epochId,
      estimateMicro,
      actualMicro,
      quotaMicro,
      log: {
        requestId: newRequestId(),
        depositorAddress: depositor,
        epochId,
        timestamp: nowSec,
        model: body.model,
        inputTokens: result.usage?.prompt_tokens ?? null,
        outputTokens: result.usage?.completion_tokens ?? null,
        costUsdMicro: usdToMicro(result.costUsd),
        veniceRequestId: result.veniceRequestId,
      },
    });

    // The depositor got their inference; if the settled cost pushed them past
    // quota they just can't make NEW requests this epoch (rejected at the gate).
    if (settle.lockedOut) {
      c.header('x-cache-quota-lockout', 'true');
    }

    return c.json(result.payload, 200);
  });

  return app;
}
