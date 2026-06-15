import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeQuota,
  sharePct,
  buildQuotaState,
  hasQuotaFor,
  epochIdFor,
  weekIdFor,
  epochStartSeconds,
  epochStartIso,
  usdToMicro,
  microToUsd,
  formatVdiem18,
} from '../lib/quota.js';

const ONE = 10n ** 18n;

test('computeQuota: 0 supply → 0 quota', () => {
  assert.equal(computeQuota({ vDiemBalance: 5n * ONE, totalSupply: 0n, vaultAllowanceUsd: 50 }), 0);
});

test('computeQuota: 0 balance → 0 quota', () => {
  assert.equal(computeQuota({ vDiemBalance: 0n, totalSupply: 100n * ONE, vaultAllowanceUsd: 50 }), 0);
});

test('computeQuota: 100% share → full allowance', () => {
  assert.equal(
    computeQuota({ vDiemBalance: 100n * ONE, totalSupply: 100n * ONE, vaultAllowanceUsd: 50 }),
    50,
  );
});

test('computeQuota: 21% share of 50 USD → 10.5', () => {
  const q = computeQuota({ vDiemBalance: 21n * ONE, totalSupply: 100n * ONE, vaultAllowanceUsd: 50 });
  assert.ok(Math.abs(q - 10.5) < 1e-9, `expected ~10.5 got ${q}`);
});

test('computeQuota: fractional one-third share', () => {
  const q = computeQuota({ vDiemBalance: ONE, totalSupply: 3n * ONE, vaultAllowanceUsd: 90 });
  assert.ok(Math.abs(q - 30) < 1e-6, `expected ~30 got ${q}`);
});

test('computeQuota: balance > supply clamps to 100%', () => {
  const q = computeQuota({ vDiemBalance: 200n * ONE, totalSupply: 100n * ONE, vaultAllowanceUsd: 50 });
  assert.equal(q, 50);
});

test('computeQuota: negative inputs treated as 0', () => {
  assert.equal(computeQuota({ vDiemBalance: -5n, totalSupply: 100n, vaultAllowanceUsd: 50 }), 0);
  assert.equal(computeQuota({ vDiemBalance: 5n, totalSupply: -100n, vaultAllowanceUsd: 50 }), 0);
  assert.equal(computeQuota({ vDiemBalance: 5n, totalSupply: 100n, vaultAllowanceUsd: -50 }), 0);
});

test('computeQuota: tiny share retains precision (ppb)', () => {
  // 1 wei of 1e18 supply = 1e-18 share; with $1e9 allowance ≈ $1e-9 (rounds via ppb).
  const q = computeQuota({ vDiemBalance: 1n, totalSupply: ONE, vaultAllowanceUsd: 1 });
  assert.ok(q >= 0 && q < 1e-6, `tiny share should be ~0..epsilon, got ${q}`);
});

test('quotas sum to the allowance (no double-count)', () => {
  const total = 100n * ONE;
  const allowance = 50;
  const a = computeQuota({ vDiemBalance: 50n * ONE, totalSupply: total, vaultAllowanceUsd: allowance });
  const b = computeQuota({ vDiemBalance: 30n * ONE, totalSupply: total, vaultAllowanceUsd: allowance });
  const c = computeQuota({ vDiemBalance: 20n * ONE, totalSupply: total, vaultAllowanceUsd: allowance });
  assert.ok(Math.abs(a + b + c - allowance) < 1e-9, `sum ${a + b + c} != ${allowance}`);
});

test('sharePct: half supply → 50%', () => {
  assert.equal(sharePct(50n * ONE, 100n * ONE), 50);
});

test('sharePct: degenerate inputs → 0', () => {
  assert.equal(sharePct(0n, 100n), 0);
  assert.equal(sharePct(5n, 0n), 0);
});

test('buildQuotaState: remaining = quota - consumed (clamped)', () => {
  const s = buildQuotaState({
    depositorAddress: '0x0000000000000000000000000000000000000001',
    epochId: 19887,
    vDiemBalanceAtEpoch: 21n * ONE,
    totalVDiemSupplyAtEpoch: 100n * ONE,
    vaultAllowanceUsd: 50,
    consumedUsd: 3.2,
  });
  assert.ok(Math.abs(s.quotaUsd - 10.5) < 1e-9);
  assert.ok(Math.abs(s.remainingUsd - 7.3) < 1e-9);
});

test('buildQuotaState: over-consumption clamps remaining to 0', () => {
  const s = buildQuotaState({
    depositorAddress: '0x0000000000000000000000000000000000000001',
    epochId: 1,
    vDiemBalanceAtEpoch: ONE,
    totalVDiemSupplyAtEpoch: 100n * ONE,
    vaultAllowanceUsd: 50,
    consumedUsd: 999,
  });
  assert.equal(s.remainingUsd, 0);
});

test('hasQuotaFor: respects remaining', () => {
  const s = buildQuotaState({
    depositorAddress: '0x0000000000000000000000000000000000000001',
    epochId: 1,
    vDiemBalanceAtEpoch: 50n * ONE,
    totalVDiemSupplyAtEpoch: 100n * ONE,
    vaultAllowanceUsd: 50,
    consumedUsd: 20,
  });
  // remaining = 5
  assert.equal(hasQuotaFor(s, 4), true);
  assert.equal(hasQuotaFor(s, 6), false);
});

test('epochIdFor: floor(seconds / 86400)', () => {
  assert.equal(epochIdFor(0), 0);
  assert.equal(epochIdFor(86_399), 0);
  assert.equal(epochIdFor(86_400), 1);
});

test('weekIdFor: floor(seconds / 604800)', () => {
  assert.equal(weekIdFor(604_799), 0);
  assert.equal(weekIdFor(604_800), 1);
});

test('epochStart helpers round-trip', () => {
  const epoch = epochIdFor(1_749_168_000); // some day
  assert.equal(epochStartSeconds(epoch), epoch * 86_400);
  assert.ok(epochStartIso(epoch).endsWith('T00:00:00.000Z'));
});

test('usd <-> micro conversions are exact for cents', () => {
  assert.equal(usdToMicro(10.5), 10_500_000);
  assert.equal(microToUsd(10_500_000), 10.5);
  assert.equal(microToUsd(usdToMicro(3.21)), 3.21);
});

test('formatVdiem18: trims trailing zeros', () => {
  assert.equal(formatVdiem18(10n * ONE + ONE / 2n), '10.5');
  assert.equal(formatVdiem18(ONE), '1');
  assert.equal(formatVdiem18(0n), '0');
  assert.equal(formatVdiem18(1n), '0.000000000000000001');
});
