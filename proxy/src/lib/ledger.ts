/**
 * sqlite ledger.
 *
 * Tables (spec §7):
 *   api_keys      — hash(key) → depositor, with revocation
 *   daily_usage   — per-depositor per-epoch consumption (micro-USD)
 *   request_log   — per-request audit trail
 *   weekly_roots  — published Merkle roots
 *
 * USD is stored as integer micro-USD (1e-6 USD). vDIEM balances are stored as
 * decimal strings (bigint) because sqlite INTEGER is only 64-bit and vDIEM is
 * 18-decimal wei.
 *
 * The ledger is the source of truth the weekly Merkle root commits to. Anyone
 * can re-derive the root from the IPFS-pinned request_log and check it against
 * the on-chain value, so the backend cannot inflate a depositor's usage beyond
 * what they actually requested, nor exceed their math-bounded quota.
 */

import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS api_keys (
  key_hash TEXT PRIMARY KEY,
  depositor_address TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE TABLE IF NOT EXISTS daily_usage (
  depositor_address TEXT NOT NULL,
  epoch_id INTEGER NOT NULL,
  consumed_usd_micro INTEGER NOT NULL DEFAULT 0,
  request_count INTEGER NOT NULL DEFAULT 0,
  vdiem_balance_at_epoch TEXT NOT NULL,
  PRIMARY KEY (depositor_address, epoch_id)
);

CREATE TABLE IF NOT EXISTS request_log (
  request_id TEXT PRIMARY KEY,
  depositor_address TEXT NOT NULL,
  epoch_id INTEGER NOT NULL,
  timestamp INTEGER NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cost_usd_micro INTEGER NOT NULL,
  venice_request_id TEXT
);

CREATE TABLE IF NOT EXISTS weekly_roots (
  week_id INTEGER PRIMARY KEY,
  root TEXT NOT NULL,
  ipfs_pointer TEXT NOT NULL,
  on_chain_tx TEXT,
  published_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_request_log_depositor_epoch
  ON request_log(depositor_address, epoch_id);
CREATE INDEX IF NOT EXISTS idx_daily_usage_epoch
  ON daily_usage(epoch_id);
`;

export interface ApiKeyRow {
  key_hash: string;
  depositor_address: string;
  created_at: number;
  revoked_at: number | null;
}

export interface DailyUsageRow {
  depositor_address: string;
  epoch_id: number;
  consumed_usd_micro: number;
  request_count: number;
  vdiem_balance_at_epoch: string;
}

export interface RequestLogInput {
  requestId: string;
  depositorAddress: string;
  epochId: number;
  timestamp: number;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsdMicro: number;
  veniceRequestId: string | null;
}

export interface WeeklyRootRow {
  week_id: number;
  root: string;
  ipfs_pointer: string;
  on_chain_tx: string | null;
  published_at: number;
}

/** Aggregated per-depositor consumption for a week (Merkle leaf source). */
export interface WeekAggregateRow {
  depositor_address: string;
  total_consumed_usd_micro: number;
  request_count: number;
}

export class Ledger {
  readonly db: Database.Database;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.migrate();
  }

  /** Idempotent schema creation. Safe to call repeatedly. */
  migrate(): void {
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  // --- api_keys ------------------------------------------------------------

  insertApiKey(keyHash: string, depositorAddress: string, createdAt: number): void {
    this.db
      .prepare(
        `INSERT INTO api_keys (key_hash, depositor_address, created_at, revoked_at)
         VALUES (?, ?, ?, NULL)`,
      )
      .run(keyHash, depositorAddress.toLowerCase(), createdAt);
  }

  getApiKey(keyHash: string): ApiKeyRow | undefined {
    return this.db
      .prepare(`SELECT * FROM api_keys WHERE key_hash = ?`)
      .get(keyHash) as ApiKeyRow | undefined;
  }

  /** Resolve a live (non-revoked) key to its depositor address, or null. */
  resolveDepositor(keyHash: string): `0x${string}` | null {
    const row = this.getApiKey(keyHash);
    if (!row || row.revoked_at !== null) return null;
    return row.depositor_address as `0x${string}`;
  }

  revokeApiKey(keyHash: string, revokedAt: number): boolean {
    const res = this.db
      .prepare(`UPDATE api_keys SET revoked_at = ? WHERE key_hash = ? AND revoked_at IS NULL`)
      .run(revokedAt, keyHash);
    return res.changes > 0;
  }

  // --- daily_usage ---------------------------------------------------------

  getDailyUsage(depositorAddress: string, epochId: number): DailyUsageRow | undefined {
    return this.db
      .prepare(`SELECT * FROM daily_usage WHERE depositor_address = ? AND epoch_id = ?`)
      .get(depositorAddress.toLowerCase(), epochId) as DailyUsageRow | undefined;
  }

  /** Micro-USD consumed by a depositor in an epoch (0 if none recorded). */
  consumedMicro(depositorAddress: string, epochId: number): number {
    const row = this.getDailyUsage(depositorAddress, epochId);
    return row ? row.consumed_usd_micro : 0;
  }

  /**
   * Add `costMicro` to a depositor's epoch consumption and bump request_count.
   * Upserts the row, recording the vDIEM snapshot the quota was computed from.
   * Atomic via INSERT ... ON CONFLICT.
   */
  addUsage(args: {
    depositorAddress: string;
    epochId: number;
    costMicro: number;
    vDiemBalanceAtEpoch: bigint;
  }): void {
    this.db
      .prepare(
        `INSERT INTO daily_usage
           (depositor_address, epoch_id, consumed_usd_micro, request_count, vdiem_balance_at_epoch)
         VALUES (?, ?, ?, 1, ?)
         ON CONFLICT(depositor_address, epoch_id) DO UPDATE SET
           consumed_usd_micro = consumed_usd_micro + excluded.consumed_usd_micro,
           request_count = request_count + 1`,
      )
      .run(
        args.depositorAddress.toLowerCase(),
        args.epochId,
        args.costMicro,
        args.vDiemBalanceAtEpoch.toString(),
      );
  }

  /**
   * Atomic quota check-and-debit (FIX-1, spec §FIX-1).
   *
   * SELECT consumed; if consumed + estimate ≤ quota, UPDATE += estimate and
   * bump request_count. Returns `{ ok: true }` if reserved, `{ ok: false }` if
   * it would exceed quota. The SELECT and UPDATE run inside a single
   * better-sqlite3 `db.transaction(...)` so two concurrent requests from the
   * same depositor can never both pass the check and both bill (the race the
   * old read-check-forward-addUsage flow allowed).
   *
   * The reserved amount is the pre-flight ESTIMATE; the actual cost is
   * reconciled afterwards via {@link settleActualCost}.
   */
  tryReserveQuota(args: {
    depositor: `0x${string}`;
    epochId: number;
    estimateMicro: bigint;
    quotaMicro: bigint;
    vDiemBalanceWei: bigint;
  }): { ok: true; consumedAfter: bigint } | { ok: false; consumedBefore: bigint } {
    const tx = this.db.transaction((a: typeof args) => {
      const row = this.db
        .prepare(
          `SELECT consumed_usd_micro FROM daily_usage
           WHERE depositor_address = ? AND epoch_id = ?`,
        )
        .get(a.depositor.toLowerCase(), a.epochId) as
        | { consumed_usd_micro: number | bigint }
        | undefined;
      const before = row ? BigInt(row.consumed_usd_micro) : 0n;
      const after = before + a.estimateMicro;
      if (after > a.quotaMicro) {
        return { ok: false as const, consumedBefore: before };
      }
      this.db
        .prepare(
          `INSERT INTO daily_usage
             (depositor_address, epoch_id, consumed_usd_micro, request_count, vdiem_balance_at_epoch)
           VALUES (?, ?, ?, 1, ?)
           ON CONFLICT(depositor_address, epoch_id) DO UPDATE SET
             consumed_usd_micro = excluded.consumed_usd_micro,
             request_count = request_count + 1`,
        )
        .run(a.depositor.toLowerCase(), a.epochId, after.toString(), a.vDiemBalanceWei.toString());
      return { ok: true as const, consumedAfter: after };
    });
    return tx(args);
  }

  /**
   * Reconcile a previously-reserved estimate with the actual cost (FIX-2 / FIX-4).
   *
   * delta = actual − estimate (may be negative when Venice billed less than the
   * estimate, freeing quota; positive when it billed more). The `consumed +=
   * delta` UPDATE and the audit `logRequest` run inside the SAME
   * `db.transaction(...)`, so a crash can never desync `daily_usage` from
   * `request_log` (FIX-4).
   *
   * Returns the post-settle consumed total and a `lockedOut` flag set when the
   * settled total exceeds quota — the depositor still gets THIS response, but
   * subsequent requests are rejected at {@link tryReserveQuota} until next epoch.
   * Bounds the worst-case overshoot at exactly one request's actual-minus-estimate.
   *
   * `log` is optional: omit it to release a reservation (e.g. on upstream error)
   * without writing a billable audit row.
   */
  settleActualCost(args: {
    depositor: `0x${string}`;
    epochId: number;
    estimateMicro: bigint;
    actualMicro: bigint;
    quotaMicro: bigint;
    log?: RequestLogInput;
  }): { consumedAfter: bigint; lockedOut: boolean } {
    const tx = this.db.transaction((a: typeof args) => {
      const delta = a.actualMicro - a.estimateMicro;
      this.db
        .prepare(
          `UPDATE daily_usage SET consumed_usd_micro = consumed_usd_micro + ?
           WHERE depositor_address = ? AND epoch_id = ?`,
        )
        .run(Number(delta), a.depositor.toLowerCase(), a.epochId);
      const row = this.db
        .prepare(
          `SELECT consumed_usd_micro FROM daily_usage
           WHERE depositor_address = ? AND epoch_id = ?`,
        )
        .get(a.depositor.toLowerCase(), a.epochId) as
        | { consumed_usd_micro: number | bigint }
        | undefined;
      const consumedAfter = row ? BigInt(row.consumed_usd_micro) : 0n;
      if (a.log) this.logRequest(a.log);
      return { consumedAfter, lockedOut: consumedAfter > a.quotaMicro };
    });
    return tx(args);
  }

  // --- request_log ---------------------------------------------------------

  logRequest(input: RequestLogInput): void {
    this.db
      .prepare(
        `INSERT INTO request_log
           (request_id, depositor_address, epoch_id, timestamp, model,
            input_tokens, output_tokens, cost_usd_micro, venice_request_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.requestId,
        input.depositorAddress.toLowerCase(),
        input.epochId,
        input.timestamp,
        input.model,
        input.inputTokens,
        input.outputTokens,
        input.costUsdMicro,
        input.veniceRequestId,
      );
  }

  // --- weekly_roots --------------------------------------------------------

  /** Aggregate request_log into per-depositor weekly totals (Merkle source). */
  aggregateWeek(weekId: number): WeekAggregateRow[] {
    const weekStart = weekId * 604_800;
    const weekEnd = weekStart + 604_800;
    return this.db
      .prepare(
        `SELECT depositor_address,
                SUM(cost_usd_micro) AS total_consumed_usd_micro,
                COUNT(*) AS request_count
         FROM request_log
         WHERE timestamp >= ? AND timestamp < ?
         GROUP BY depositor_address
         ORDER BY depositor_address ASC`,
      )
      .all(weekStart, weekEnd) as WeekAggregateRow[];
  }

  insertWeeklyRoot(row: {
    weekId: number;
    root: string;
    ipfsPointer: string;
    onChainTx: string | null;
    publishedAt: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO weekly_roots (week_id, root, ipfs_pointer, on_chain_tx, published_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(week_id) DO UPDATE SET
           root = excluded.root,
           ipfs_pointer = excluded.ipfs_pointer,
           on_chain_tx = excluded.on_chain_tx,
           published_at = excluded.published_at`,
      )
      .run(row.weekId, row.root, row.ipfsPointer, row.onChainTx, row.publishedAt);
  }

  getWeeklyRoot(weekId: number): WeeklyRootRow | undefined {
    return this.db
      .prepare(`SELECT * FROM weekly_roots WHERE week_id = ?`)
      .get(weekId) as WeeklyRootRow | undefined;
  }

  latestWeeklyRoot(): WeeklyRootRow | undefined {
    return this.db
      .prepare(`SELECT * FROM weekly_roots ORDER BY week_id DESC LIMIT 1`)
      .get() as WeeklyRootRow | undefined;
  }
}
