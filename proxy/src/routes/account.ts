/**
 * GET /v1/account — depositor dashboard state (spec §5).
 *
 * Auth: bearer cache_sk_ token. Returns the depositor's vDIEM share, epoch
 * quota, today's usage, and the latest weekly-root attestation status.
 */

import { Hono } from 'hono';
import type { AppDeps } from '../lib/context.js';
import { hashApiKey, parseBearer } from '../lib/crypto.js';
import {
  buildQuotaState,
  epochIdFor,
  epochStartIso,
  weekIdFor,
  sharePct,
  microToUsd,
  formatVdiem18,
} from '../lib/quota.js';

export function createAccountRoutes(deps: AppDeps): Hono {
  const app = new Hono();
  const { ledger, vault } = deps;

  app.get('/v1/account', async (c) => {
    const token = parseBearer(c.req.header('authorization'));
    if (!token) return c.json({ error: 'missing bearer token' }, 401);

    const depositor = ledger.resolveDepositor(hashApiKey(token));
    if (!depositor) return c.json({ error: 'invalid or revoked API key' }, 401);

    const nowSec = Math.floor(Date.now() / 1000);
    const epochId = epochIdFor(nowSec);
    const weekId = weekIdFor(nowSec);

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

    const latestRoot = ledger.latestWeeklyRoot();

    return c.json({
      depositor,
      vdiem_balance: formatVdiem18(balance),
      share_pct: sharePct(balance, totalSupply),
      epoch_id: epochId,
      epoch_start: epochStartIso(epochId),
      vault_allowance_today: quota.vaultAllowanceUsd,
      your_quota_today: quota.quotaUsd,
      your_used_today: quota.consumedUsd,
      your_remaining_today: quota.remainingUsd,
      weekly_root_status: {
        current_week: weekId,
        last_published: latestRoot ? latestRoot.week_id : null,
        ipfs_pointer: latestRoot ? latestRoot.ipfs_pointer : null,
      },
    });
  });

  return app;
}
