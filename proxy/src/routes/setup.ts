/**
 * POST /v1/setup — depositor setup flow (spec §3).
 *
 *   GET  /v1/setup/nonce → { nonce }              issue a single-use nonce
 *   POST /v1/setup        { siweMessage, signature } → { apiKey, ... }
 *   POST /v1/revoke       { } (bearer auth)        revoke the presenting key
 *
 * Flow for POST /v1/setup:
 *   1. Verify the SIWE signature (domain, chainId, nonce, expiry, signature)
 *   2. Look up the depositor's vDIEM balance at the epoch snapshot, falling
 *      back to the CURRENT balance (same-day deposits aren't in the snapshot)
 *   3. Reject only if both are < MIN_VDIEM_WEI (must be a depositor)
 *   4. Generate cache_sk_<base64url> and store sha256(key) → depositor
 *   5. Return the key ONCE, with the depositor's current quota
 *
 * Each setup issues a NEW key; prior keys stay valid until revoked.
 */

import { Hono } from 'hono';
import type { AppDeps } from '../lib/context.js';
import { verifySiwe } from '../lib/auth.js';
import { generateApiKey, hashApiKey, parseBearer } from '../lib/crypto.js';
import { buildQuotaState, epochIdFor, epochStartSeconds } from '../lib/quota.js';

export function createSetupRoutes(deps: AppDeps): Hono {
  const app = new Hono();
  const { cfg, ledger, vault, nonceStore } = deps;

  // Accept GET and POST: the dapp POSTs (no body), and a plain GET is handy for
  // manual checks. A method mismatch here surfaces in the browser as an opaque
  // "request failed (404)" on key issuance, so serve both.
  app.on(['GET', 'POST'], '/v1/setup/nonce', (c) => {
    const nonce = nonceStore.issue(Date.now());
    return c.json({ nonce, ttlSeconds: cfg.siweNonceTtlMin * 60 });
  });

  app.post('/v1/setup', async (c) => {
    let body: { siweMessage?: string; signature?: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'invalid JSON body' }, 400);
    }
    if (!body.siweMessage || !body.signature) {
      return c.json({ error: 'siweMessage and signature are required' }, 400);
    }

    const verified = await verifySiwe({
      message: body.siweMessage,
      signature: body.signature,
      expectedDomain: cfg.siweDomain,
      expectedChainId: cfg.chainId,
      nonceStore,
    });
    if (!verified.success || !verified.address) {
      return c.json({ error: `SIWE verification failed: ${verified.error}` }, 401);
    }
    const depositor = verified.address;

    // On-chain gate: must hold vDIEM to provision a key.
    const epochId = epochIdFor(Math.floor(Date.now() / 1000));
    let balance: bigint;
    let totalSupply: bigint;
    let snapshotBlock: bigint;
    try {
      snapshotBlock = await vault.blockAtEpochStart(epochId);
      balance = await vault.vDiemBalance(depositor, snapshotBlock);
      totalSupply = await vault.totalVDiemSupply(snapshotBlock);
    } catch (e: any) {
      return c.json({ error: `on-chain read failed: ${e?.message ?? e}` }, 502);
    }
    // The snapshot can't see same-day deposits (shares are fixed at the
    // epoch-start block), so fall back to the live balance: those depositors
    // get their key now and quota from the next snapshot — the response says
    // exactly when so the UI can show it.
    let activatesNextEpoch = false;
    if (balance < cfg.minVDiemWei) {
      let currentBalance: bigint;
      try {
        currentBalance = await vault.vDiemBalance(depositor);
      } catch (e: any) {
        return c.json({ error: `on-chain read failed: ${e?.message ?? e}` }, 502);
      }
      if (currentBalance < cfg.minVDiemWei) {
        return c.json(
          { error: 'address holds no vDIEM — only depositors can provision a key', vdiem_balance_wei: currentBalance.toString() },
          403,
        );
      }
      activatesNextEpoch = true;
    }

    const { apiKey, keyHash } = generateApiKey();
    ledger.insertApiKey(keyHash, depositor, Math.floor(Date.now() / 1000));

    const allowanceUsd = await vault.vaultAllowanceForEpoch(epochId);
    const quota = buildQuotaState({
      depositorAddress: depositor,
      epochId,
      vDiemBalanceAtEpoch: balance,
      totalVDiemSupplyAtEpoch: totalSupply,
      vaultAllowanceUsd: allowanceUsd,
      consumedUsd: 0,
    });

    return c.json({
      apiKey,
      depositorAddress: depositor,
      currentQuota: {
        epoch_id: quota.epochId,
        vdiem_balance_wei: balance.toString(),
        quota_usd: quota.quotaUsd,
      },
      ...(activatesNextEpoch
        ? { quota_activates_at_utc: new Date(epochStartSeconds(epochId + 1) * 1000).toISOString() }
        : {}),
      message: 'Key shown ONCE. Store it securely — it cannot be retrieved again.',
    });
  });

  // v0.1 revoke endpoint (spec §3 references it for single-use semantics).
  app.post('/v1/revoke', (c) => {
    const token = parseBearer(c.req.header('authorization'));
    if (!token) return c.json({ error: 'missing bearer token' }, 401);
    const revoked = ledger.revokeApiKey(hashApiKey(token), Math.floor(Date.now() / 1000));
    if (!revoked) return c.json({ error: 'key not found or already revoked' }, 404);
    return c.json({ revoked: true });
  });

  return app;
}
