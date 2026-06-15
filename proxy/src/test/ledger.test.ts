import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Ledger } from '../lib/ledger.js';

function freshLedger(): Ledger {
  return new Ledger(':memory:');
}

const DEP_A = '0x00000000000000000000000000000000000000aa';
const DEP_B = '0x00000000000000000000000000000000000000bb';

test('migrate is idempotent', () => {
  const l = freshLedger();
  assert.doesNotThrow(() => {
    l.migrate();
    l.migrate();
  });
  l.close();
});

test('all four tables exist', () => {
  const l = freshLedger();
  const names = l.db
    .prepare(`SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`)
    .all()
    .map((r: any) => r.name);
  for (const t of ['api_keys', 'daily_usage', 'request_log', 'weekly_roots']) {
    assert.ok(names.includes(t), `missing table ${t}`);
  }
  l.close();
});

test('api_keys: insert, resolve, revoke round-trip', () => {
  const l = freshLedger();
  l.insertApiKey('hashA', DEP_A, 1000);
  assert.equal(l.resolveDepositor('hashA'), DEP_A.toLowerCase());

  // unknown key resolves to null
  assert.equal(l.resolveDepositor('nope'), null);

  // revoke → no longer resolves
  assert.equal(l.revokeApiKey('hashA', 2000), true);
  assert.equal(l.resolveDepositor('hashA'), null);

  // double revoke is a no-op
  assert.equal(l.revokeApiKey('hashA', 3000), false);
  l.close();
});

test('api_keys: stores depositor lowercased', () => {
  const l = freshLedger();
  l.insertApiKey('h', '0xAbCdEf0000000000000000000000000000000000', 1);
  assert.equal(l.resolveDepositor('h'), '0xabcdef0000000000000000000000000000000000');
  l.close();
});

test('daily_usage: addUsage upserts and accumulates', () => {
  const l = freshLedger();
  l.addUsage({ depositorAddress: DEP_A, epochId: 5, costMicro: 1_000_000, vDiemBalanceAtEpoch: 42n });
  l.addUsage({ depositorAddress: DEP_A, epochId: 5, costMicro: 500_000, vDiemBalanceAtEpoch: 42n });

  const row = l.getDailyUsage(DEP_A, 5)!;
  assert.equal(row.consumed_usd_micro, 1_500_000);
  assert.equal(row.request_count, 2);
  assert.equal(row.vdiem_balance_at_epoch, '42');
  assert.equal(l.consumedMicro(DEP_A, 5), 1_500_000);
  l.close();
});

test('daily_usage: epochs are isolated', () => {
  const l = freshLedger();
  l.addUsage({ depositorAddress: DEP_A, epochId: 1, costMicro: 100, vDiemBalanceAtEpoch: 1n });
  l.addUsage({ depositorAddress: DEP_A, epochId: 2, costMicro: 200, vDiemBalanceAtEpoch: 1n });
  assert.equal(l.consumedMicro(DEP_A, 1), 100);
  assert.equal(l.consumedMicro(DEP_A, 2), 200);
  assert.equal(l.consumedMicro(DEP_A, 3), 0);
  l.close();
});

test('request_log: insert and aggregate by week', () => {
  const l = freshLedger();
  // weekId 2 spans [2*604800, 3*604800)
  const t = 2 * 604_800 + 10;
  l.logRequest({
    requestId: 'r1',
    depositorAddress: DEP_A,
    epochId: 14,
    timestamp: t,
    model: 'llama-3.3-70b',
    inputTokens: 100,
    outputTokens: 50,
    costUsdMicro: 1000,
    veniceRequestId: 'v1',
  });
  l.logRequest({
    requestId: 'r2',
    depositorAddress: DEP_A,
    epochId: 14,
    timestamp: t + 100,
    model: 'llama-3.3-70b',
    inputTokens: 10,
    outputTokens: 5,
    costUsdMicro: 500,
    veniceRequestId: 'v2',
  });
  l.logRequest({
    requestId: 'r3',
    depositorAddress: DEP_B,
    epochId: 14,
    timestamp: t + 200,
    model: 'llama-3.3-70b',
    inputTokens: 1,
    outputTokens: 1,
    costUsdMicro: 250,
    veniceRequestId: 'v3',
  });

  const agg = l.aggregateWeek(2);
  assert.equal(agg.length, 2);
  const a = agg.find((r) => r.depositor_address === DEP_A.toLowerCase())!;
  assert.equal(a.total_consumed_usd_micro, 1500);
  assert.equal(a.request_count, 2);
  const b = agg.find((r) => r.depositor_address === DEP_B.toLowerCase())!;
  assert.equal(b.total_consumed_usd_micro, 250);
  assert.equal(b.request_count, 1);
  l.close();
});

test('request_log: aggregate excludes other weeks', () => {
  const l = freshLedger();
  l.logRequest({
    requestId: 'r1',
    depositorAddress: DEP_A,
    epochId: 0,
    timestamp: 10, // week 0
    model: 'm',
    inputTokens: null,
    outputTokens: null,
    costUsdMicro: 999,
    veniceRequestId: null,
  });
  assert.equal(l.aggregateWeek(1).length, 0);
  assert.equal(l.aggregateWeek(0).length, 1);
  l.close();
});

test('request_log: primary key prevents duplicate ids', () => {
  const l = freshLedger();
  const row = {
    requestId: 'dup',
    depositorAddress: DEP_A,
    epochId: 0,
    timestamp: 1,
    model: 'm',
    inputTokens: null,
    outputTokens: null,
    costUsdMicro: 1,
    veniceRequestId: null,
  };
  l.logRequest(row);
  assert.throws(() => l.logRequest(row));
  l.close();
});

test('weekly_roots: insert, get, latest, upsert', () => {
  const l = freshLedger();
  l.insertWeeklyRoot({ weekId: 2806, root: '0xaaa', ipfsPointer: 'ipfs://a', onChainTx: null, publishedAt: 100 });
  l.insertWeeklyRoot({ weekId: 2807, root: '0xbbb', ipfsPointer: 'ipfs://b', onChainTx: '0xtx', publishedAt: 200 });

  assert.equal(l.getWeeklyRoot(2806)!.root, '0xaaa');
  assert.equal(l.latestWeeklyRoot()!.week_id, 2807);

  // upsert replaces
  l.insertWeeklyRoot({ weekId: 2806, root: '0xccc', ipfsPointer: 'ipfs://c', onChainTx: '0xtx2', publishedAt: 300 });
  assert.equal(l.getWeeklyRoot(2806)!.root, '0xccc');
  assert.equal(l.getWeeklyRoot(2806)!.on_chain_tx, '0xtx2');
  l.close();
});
