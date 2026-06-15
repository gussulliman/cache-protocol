/**
 * HTTP route tests for POST /v1/setup — issuance gating around the epoch
 * snapshot.
 *
 * The midnight-UTC snapshot can't see a deposit made later the same day, so
 * issuance falls back to the LIVE balance: snapshot holders issue with today's
 * quota, same-day depositors issue immediately with quota 0 plus an explicit
 * `quota_activates_at_utc`, and non-holders still get 403.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { privateKeyToAccount } from 'viem/accounts';
import { createApp } from '../server.js';
import { Ledger } from '../lib/ledger.js';
import { NonceStore, buildSiweMessage } from '../lib/auth.js';
import { loadConfig } from '../lib/env.js';
import { epochIdFor, epochStartSeconds } from '../lib/quota.js';
import type { Vault } from '../lib/vault.js';
import type { AppDeps } from '../lib/context.js';

// Deterministic test wallet (NOT a real funded key — test fixture only).
const PK = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as const;
const account = privateKeyToAccount(PK);
const DOMAIN = 'cache.puttowork.co';
const URI = 'https://cache.puttowork.co';

/**
 * Fake vault with distinct snapshot vs live balances. The route reads the
 * snapshot with an explicit blockNumber and the live balance without one,
 * which is what this mock keys on.
 */
function fakeVault(snapshotWei: bigint, currentWei: bigint): Vault {
  return {
    async blockAtEpochStart() {
      return 1n;
    },
    async vDiemBalance(_addr: `0x${string}`, blockNumber?: bigint) {
      return blockNumber === undefined ? currentWei : snapshotWei;
    },
    async totalVDiemSupply() {
      return 10n ** 18n;
    },
    async vaultAllowanceForEpoch() {
      return 100;
    },
  } as unknown as Vault;
}

function buildApp(snapshotWei: bigint, currentWei: bigint) {
  const cfg = loadConfig({ veniceApiKey: '', ledgerDbPath: ':memory:' });
  const deps: AppDeps = {
    cfg,
    ledger: new Ledger(':memory:'),
    vault: fakeVault(snapshotWei, currentWei),
    nonceStore: new NonceStore(60_000),
  };
  return createApp(deps);
}

async function postSetup(app: ReturnType<typeof createApp>): Promise<Response> {
  const nonceRes = await app.fetch(new Request('http://local/v1/setup/nonce'));
  const { nonce } = (await nonceRes.json()) as { nonce: string };
  const now = Date.now();
  const message = buildSiweMessage({
    address: account.address,
    domain: DOMAIN,
    uri: URI,
    chainId: 8453,
    nonce,
    issuedAt: new Date(now).toISOString(),
    expirationTime: new Date(now + 5 * 60_000).toISOString(),
  });
  const signature = await account.signMessage({ message });
  return app.fetch(
    new Request('http://local/v1/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ siweMessage: message, signature }),
    }),
  );
}

test('setup: snapshot holder issues with live quota and no activation note', async () => {
  const res = await postSetup(buildApp(10n ** 18n, 10n ** 18n));
  assert.equal(res.status, 200);
  const json: any = await res.json();
  assert.match(json.apiKey, /^cache_sk_/);
  assert.equal(json.quota_activates_at_utc, undefined);
  assert.ok(Number(json.currentQuota.quota_usd) > 0);
});

test('setup: same-day depositor (snapshot 0, live > 0) issues now, quota activates next epoch', async () => {
  const res = await postSetup(buildApp(0n, 10n ** 18n));
  assert.equal(res.status, 200);
  const json: any = await res.json();
  assert.match(json.apiKey, /^cache_sk_/);
  assert.equal(Number(json.currentQuota.quota_usd), 0);
  const expected = new Date(
    epochStartSeconds(epochIdFor(Math.floor(Date.now() / 1000)) + 1) * 1000,
  ).toISOString();
  assert.equal(json.quota_activates_at_utc, expected);
});

test('setup: non-holder (snapshot and live both 0) is rejected 403', async () => {
  const res = await postSetup(buildApp(0n, 0n));
  assert.equal(res.status, 403);
  const json: any = await res.json();
  assert.match(json.error, /holds no vDIEM/);
});

test('nonce: dapp POST and plain GET both return a nonce (method mismatch was a 404)', async () => {
  const app = buildApp(10n ** 18n, 10n ** 18n);
  for (const method of ['POST', 'GET'] as const) {
    const res = await app.fetch(new Request('http://local/v1/setup/nonce', { method }));
    assert.equal(res.status, 200, `${method} should 200`);
    const json: any = await res.json();
    assert.ok(typeof json.nonce === 'string' && json.nonce.length > 0, `${method} returns a nonce`);
  }
});

test('cors: cross-origin preflight from the dapp is allowed', async () => {
  const app = buildApp(10n ** 18n, 10n ** 18n);
  const res = await app.fetch(
    new Request('http://local/v1/setup', {
      method: 'OPTIONS',
      headers: {
        origin: 'https://cache.puttowork.co',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type,authorization',
      },
    }),
  );
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  const allowed = (res.headers.get('access-control-allow-headers') ?? '').toLowerCase();
  assert.ok(allowed.includes('content-type') && allowed.includes('authorization'));
});
