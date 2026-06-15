/**
 * merkle-publish — build + persist a week's usage attestation.
 *
 *   npm run merkle-publish [-- <weekId>]
 *
 * Aggregates request_log for the given week (default: previous completed
 * week), builds the sorted-pair Merkle tree, writes the leaf set to
 * proxy/out/weekly-<weekId>.json, records the root in the weekly_roots table,
 * and prints the root for the operator to publish on-chain (Sprint 6:
 * CacheUsageLogger).
 *
 * ⚠️ This does NOT push on-chain and does NOT pin to a real IPFS service in v0
 * (see lib/merkle.ts publishToIpfs). It is a local, offline tool.
 */

import { buildDeps } from '../lib/context.js';
import { buildWeeklyTree, publishToIpfs, type WeeklyRecord } from '../lib/merkle.js';
import { weekIdFor } from '../lib/quota.js';

async function main(): Promise<void> {
  const deps = buildDeps();
  const arg = process.argv[2];
  const nowSec = Math.floor(Date.now() / 1000);
  const weekId = arg !== undefined ? Number(arg) : weekIdFor(nowSec) - 1;

  const agg = deps.ledger.aggregateWeek(weekId);
  const records: WeeklyRecord[] = agg.map((r) => ({
    depositor: r.depositor_address as `0x${string}`,
    weekId,
    totalConsumedUsdMicro: BigInt(r.total_consumed_usd_micro ?? 0),
    requestCount: r.request_count,
  }));

  const { root } = buildWeeklyTree(records);
  const ipfsPointer = await publishToIpfs(records, weekId);

  deps.ledger.insertWeeklyRoot({
    weekId,
    root,
    ipfsPointer,
    onChainTx: null,
    publishedAt: nowSec,
  });

  // eslint-disable-next-line no-console
  console.log(
    JSON.stringify(
      { weekId, depositors: records.length, root, ipfsPointer, note: 'publish root on-chain via CacheUsageLogger (Sprint 6)' },
      null,
      2,
    ),
  );
  deps.ledger.close();
}

main().catch((e) => {
  // eslint-disable-next-line no-console
  console.error(e);
  process.exit(1);
});
