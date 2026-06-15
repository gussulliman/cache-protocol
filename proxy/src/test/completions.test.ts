/**
 * HTTP route tests for POST /v1/chat/completions (Sprint 5b FIX-6).
 *
 * Drives the Hono router in-process via `app.fetch(new Request(...))` — no real
 * HTTP server. The Venice upstream is the deterministic offline stub (empty
 * veniceApiKey); the stub's `_stubCompletionTokens` hook pins the ACTUAL cost
 * independently of the pre-flight estimate (driven by `max_tokens`), so the
 * reserve → settle billing path is fully deterministic.
 *
 * Quota math: with a fake vault reporting balance == totalSupply (100% share),
 * a depositor's quota equals the vault daily allowance in USD. Pricing for an
 * unknown model falls back to outputPerM = $1.0/M tokens, so
 *   estimateUsd ≈ max_tokens / 1e6   and   actualUsd ≈ _stubCompletionTokens / 1e6.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server.js';
import { Ledger } from '../lib/ledger.js';
import { NonceStore } from '../lib/auth.js';
import { loadConfig } from '../lib/env.js';
import { hashApiKey } from '../lib/crypto.js';
import { epochIdFor } from '../lib/quota.js';
import type { Vault } from '../lib/vault.js';
import type { AppDeps } from '../lib/context.js';

const DEPOSITOR = '0x00000000000000000000000000000000000000aa';
const API_KEY = 'cache_sk_testkeytestkeytestkeytestkeytestkey';

/** Fake vault: 100% share, fixed allowance — no on-chain RPC. */
function fakeVault(allowanceUsd: number): Vault {
  return {
    async blockAtEpochStart() {
      return 1n;
    },
    async vDiemBalance() {
      return 1n;
    },
    async totalVDiemSupply() {
      return 1n;
    },
    async vaultAllowanceForEpoch() {
      return allowanceUsd;
    },
  } as unknown as Vault;
}

function buildTestApp(allowanceUsd: number) {
  const cfg = loadConfig({ veniceApiKey: '', ledgerDbPath: ':memory:' });
  const ledger = new Ledger(':memory:');
  const deps: AppDeps = {
    cfg,
    ledger,
    vault: fakeVault(allowanceUsd),
    nonceStore: new NonceStore(60_000),
  };
  ledger.insertApiKey(hashApiKey(API_KEY), DEPOSITOR, 1000);
  return { app: createApp(deps), ledger };
}

async function post(app: ReturnType<typeof createApp>, body: any): Promise<Response> {
  return app.fetch(
    new Request('http://local/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${API_KEY}`,
      },
      body: JSON.stringify(body),
    }),
  );
}

/** A request body. `est`/`actual` are USD; converted to the token knobs. */
function reqBody(est: number, actualUsd: number, extra: Record<string, unknown> = {}) {
  return {
    model: 'test-model', // unknown → default pricing (outputPerM = $1.0/M)
    messages: [{ role: 'user', content: '' }], // empty prompt → 0 estimate prompt cost
    max_tokens: Math.round(est * 1_000_000), // estimate = max_tokens / 1e6 USD
    _stubCompletionTokens: Math.round(actualUsd * 1_000_000), // actual = tokens / 1e6 USD
    ...extra,
  };
}

const nowEpoch = () => epochIdFor(Math.floor(Date.now() / 1000));

// FIX-1: concurrent requests from one depositor can't both bill past quota.
test('concurrent requests from same depositor are capped at quota (FIX-1)', async () => {
  // quota = $0.10, estimate = $0.05 each, actual = $0.04 each.
  const { app, ledger } = buildTestApp(0.1);
  const results = await Promise.all(
    Array.from({ length: 5 }, () => post(app, reqBody(0.05, 0.04))),
  );
  const statuses = results.map((r) => r.status);
  const ok = statuses.filter((s) => s === 200).length;
  const rejected = statuses.filter((s) => s === 402).length;

  // Only two $0.05 reservations fit under the $0.10 cap; the rest are rejected.
  assert.ok(rejected >= 1, `expected some 402s, got statuses ${statuses}`);
  assert.equal(ok + rejected, 5);

  // Total RECORDED consumption must never exceed the $0.10 (100_000 micro) cap.
  // Without FIX-1 all five would read consumed=0, pass, and bill ~$0.20.
  const recorded = ledger.consumedMicro(DEPOSITOR, nowEpoch());
  assert.ok(recorded <= 100_000, `recorded ${recorded} micro exceeds quota`);
});

// FIX-2: a single request whose actual >> estimate locks the depositor out.
test('estimate below actual locks out the depositor (FIX-2)', async () => {
  // quota = $0.10, estimate = $0.01, actual = $5.00.
  const { app } = buildTestApp(0.1);

  const r1 = await post(app, reqBody(0.01, 5.0));
  assert.equal(r1.status, 200, 'first request still returns the inference');
  assert.equal(r1.headers.get('x-cache-quota-lockout'), 'true', 'lockout flagged');

  // Settle reconciled consumed up to $5.00 (> quota), so the next request is
  // rejected at the reserve gate. Without FIX-2 (reserve-only, no settle) the
  // depositor would have consumed only $0.01 and the second request would pass.
  const r2 = await post(app, reqBody(0.01, 5.0));
  assert.equal(r2.status, 402, 'second request rejected after lockout');
});

// FIX-3: streaming is rejected with a 501, not fake-streamed.
test('streaming request returns 501 (FIX-3)', async () => {
  const { app } = buildTestApp(1.0);
  const r = await post(app, reqBody(0.01, 0.01, { stream: true }));
  assert.equal(r.status, 501);
  const body = (await r.json()) as any;
  assert.match(body.error, /streaming not supported/i);
  assert.match(body.message, /v0\.1/);
});

// FIX-2 (negative delta): settling below the estimate frees quota for reuse.
test('settle smaller than estimate refunds the difference (FIX-2)', async () => {
  // quota = $0.08, estimate = $0.05, actual = $0.02 → settle frees ~$0.03.
  const { app } = buildTestApp(0.08);

  const r1 = await post(app, reqBody(0.05, 0.02));
  assert.equal(r1.status, 200);
  assert.equal(r1.headers.get('x-cache-quota-lockout'), null, 'not locked out');

  // After settle, consumed ≈ $0.02, so a second $0.05-estimate request fits
  // ($0.02 + $0.05 ≤ $0.08). Without the refund, consumed would be stuck at the
  // reserved $0.05 and $0.05 + $0.05 = $0.10 > $0.08 would 402.
  const r2 = await post(app, reqBody(0.05, 0.02));
  assert.equal(r2.status, 200, 'freed quota lets the next request through');
});
