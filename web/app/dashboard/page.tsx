"use client";

import { useState } from "react";
import { Header } from "@/components/Header";
import { Footer } from "@/components/Footer";
import { Section, CardHeading } from "@/components/ui/Card";
import { Stat } from "@/components/ui/Stat";
import { Skeleton } from "@/components/ui/Skeleton";
import { TvlChart } from "@/components/TvlChart";
import { useVaultActivity, useVaultActivityWindow, useVaultRevenue } from "@/lib/hooks";
import type { TimeWindow } from "@/lib/hooks";
import { useStatsFeed } from "@/lib/stats";
import type { FeedStatus } from "@/lib/stats";
import { VAULT_IS_CONFIGURED } from "@/lib/wagmi";
import { formatDiem, formatUsdc, shortAddress } from "@/lib/format";

/// On-chain activity dashboard ("Analytics" in the nav). Read-only: every
/// number here comes from vault events and balances over the recent block
/// window. No wallet connection required. The pricer-decisions and active-offers
/// tables are the only off-chain surfaces — they read the backend's /stats.json
/// and fall back to an honest "feed coming online" empty state until it exists.
export default function DashboardPage() {
  const [tvlWindow, setTvlWindow] = useState<TimeWindow>("7d");

  const {
    isLoading,
    harvests,
    deposits,
    redeemRequests,
    lifecycle,
    lastHarvestTimestamp,
  } = useVaultActivity();

  // Separate windowed fetch drives the TVL chart only.
  const { isLoading: tvlLoading, tvlSeries } = useVaultActivityWindow(tvlWindow);

  // Revenue: USDC inflows into the vault + current unharvested USDC balance.
  const {
    isLoading: revenueLoading,
    inflows,
    cumulativeUsdc,
    unharvestedUsdc,
    balanceLoading,
  } = useVaultRevenue();

  // Off-chain stats feed (pricer decisions + active offers).
  const feed = useStatsFeed();

  if (!VAULT_IS_CONFIGURED) {
    return (
      <>
        <Header />
        <main className="max-w-vault mx-auto px-6 md:px-10 py-16">
          <h1 className="text-2xs text-muted uppercase tracking-label mb-6">Analytics</h1>
          <p className="text-muted">Vault not configured.</p>
        </main>
        <Footer />
      </>
    );
  }

  const daysSinceHarvest =
    lastHarvestTimestamp === undefined
      ? undefined
      : Math.floor((Date.now() / 1000 - lastHarvestTimestamp) / 86400);

  const harvestStaleness =
    daysSinceHarvest === undefined
      ? isLoading
        ? <Skeleton width="60px" />
        : "—"
      : daysSinceHarvest === 0
        ? "today"
        : `${daysSinceHarvest}d`;

  return (
    <>
      <Header />

      <main className="max-w-vault mx-auto px-6 md:px-10 py-10 md:py-14">
        <h1 className="text-2xs text-muted uppercase tracking-label mb-4">Analytics</h1>
        <p className="font-display text-3xl md:text-4xl tracking-wordmark text-text leading-[1.05] mb-4">
          On-chain activity
        </p>
        <p className="text-muted text-sm leading-[1.6] max-w-[60ch]">
          Read-only. Every number here is reconstructed from vault events and
          balances on Base over roughly the last 35 days — no wallet connection
          required.
        </p>

        {/* Headline operational stats */}
        <Section>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-x-8 gap-y-2">
            <Stat
              label="Days since last harvest"
              value={harvestStaleness}
              delta={
                lastHarvestTimestamp === undefined
                  ? "no harvests yet"
                  : new Date(lastHarvestTimestamp * 1000).toLocaleDateString(undefined, {
                      month: "short",
                      day: "numeric",
                    })
              }
            />
            <Stat label="Harvests" value={isLoading ? <Skeleton width="40px" /> : String(harvests.length)} />
            <Stat label="Deposits" value={isLoading ? <Skeleton width="40px" /> : String(deposits.length)} />
            <Stat
              label="Redeem requests"
              value={isLoading ? <Skeleton width="40px" /> : String(redeemRequests.length)}
            />
          </div>
        </Section>

        {/* Revenue — USDC payments received from marketplace sales (Surplus payouts) */}
        <Section>
          <CardHeading>Revenue</CardHeading>
          <p className="text-2xs text-subtle mb-5 max-w-[60ch]">
            USDC payments received by the vault from marketplace inference sales
            — Surplus payouts flowing in, not user withdrawals. Cumulative is
            gross revenue received over the window; unharvested is what is still
            sitting in the vault as USDC, waiting to be swapped into DIEM at the
            next harvest.
          </p>

          <div className="grid grid-cols-2 md:grid-cols-3 gap-x-8 gap-y-2 mb-8">
            <Stat
              label="Cumulative revenue"
              value={revenueLoading ? <Skeleton width="90px" /> : `$${formatUsdc(cumulativeUsdc)}`}
              delta="USDC received (≈35d)"
            />
            <Stat
              label="Unharvested USDC"
              value={balanceLoading ? <Skeleton width="90px" /> : `$${formatUsdc(unharvestedUsdc)}`}
              delta="awaiting harvest → DIEM"
            />
            <Stat
              label="Revenue payments"
              value={revenueLoading ? <Skeleton width="40px" /> : String(inflows.length)}
              delta="USDC payments received"
            />
          </div>

          <Table
            cols={["When", "From", "USDC received", "Tx"]}
            grid="grid-cols-[110px_1fr_1fr_90px]"
            isLoading={revenueLoading}
            empty="No revenue payments yet."
            rows={inflows.map((i) => ({
              key: i.txHash + i.from + i.blockNumber.toString(),
              cells: [
                <span className="text-muted tabular" key="t">{timeAgo(i.timestamp)}</span>,
                <span className="mono text-muted" key="f">{shortAddress(i.from)}</span>,
                <span className="tabular text-positive" key="u">+${formatUsdc(i.value)}</span>,
                <TxLink hash={i.txHash} key="x" />,
              ],
            }))}
          />
        </Section>

        {/* TVL over time */}
        <Section>
          <div className="flex items-start justify-between mb-5 gap-4">
            <CardHeading>TVL over time</CardHeading>
            <WindowSelector value={tvlWindow} onChange={setTvlWindow} />
          </div>
          <p className="text-2xs text-subtle mb-4 max-w-[60ch]">
            Reconstructed from events — inflows are deposits and harvested DIEM,
            outflows are claimed redemptions. An approximation of the vault&apos;s
            total assets through time, anchored to zero.
          </p>
          {tvlLoading ? <Skeleton width="100%" height="220px" /> : <TvlChart points={tvlSeries} />}
        </Section>

        {/* Pricer decisions log (off-chain feed) */}
        <Section>
          <CardHeading>Pricer decisions</CardHeading>
          <p className="text-2xs text-subtle mb-4 max-w-[60ch]">
            Most-recent pricing decisions made by the off-chain pricer (last 100).
            Each row reflects one model/channel repricing cycle.
          </p>
          <Table
            cols={["When", "Model", "Channel", "Target $/1M", "P25 ref", "P25 count", "Floor hit", "Change"]}
            grid="grid-cols-[100px_1fr_1fr_110px_110px_90px_80px_80px]"
            minWidth="780px"
            isLoading={feed.status === "loading"}
            empty={feedEmptyCopy(feed.status, "pricing decisions")}
            rows={feed.decisions.slice(0, 100).map((d, i) => ({
              key: String(d.timestamp) + i,
              cells: [
                <span className="text-muted tabular" key="t">{timeAgo(d.timestamp)}</span>,
                <span className="mono text-muted" key="m">{d.model}</span>,
                <span key="ch">{d.channel}</span>,
                <span className="tabular" key="ti">${d.targetInput.toLocaleString(undefined, { maximumFractionDigits: 2 })}</span>,
                <span className="tabular text-muted" key="rp">${d.referenceP25.toLocaleString(undefined, { maximumFractionDigits: 2 })}</span>,
                <span className="tabular text-muted" key="pc">{d.p25Count}</span>,
                <span key="fh" className={d.floorHit ? "text-danger" : "text-subtle"}>{d.floorHit ? "yes" : "no"}</span>,
                <span key="cf" className={d.changeFrac < 0 ? "text-danger tabular" : d.changeFrac > 0 ? "text-positive tabular" : "text-muted tabular"}>
                  {d.changeFrac >= 0 ? "+" : ""}{(d.changeFrac * 100).toFixed(1)}%
                </span>,
              ],
            }))}
          />
        </Section>

        {/* Active offers (off-chain feed) */}
        <Section>
          <CardHeading>Active offers</CardHeading>
          <p className="text-2xs text-subtle mb-4 max-w-[60ch]">
            Current listed prices across distribution channels, with competitor
            context. Data sourced from Surplus and carpe-diem APIs via the backend.
          </p>
          <Table
            cols={["Model", "Channel", "Our price", "Best competitor", "Our rank", "24h volume"]}
            grid="grid-cols-[1fr_1fr_110px_130px_80px_110px]"
            minWidth="700px"
            isLoading={feed.status === "loading"}
            empty={feedEmptyCopy(feed.status, "active offers")}
            rows={feed.offers.map((o, i) => ({
              key: o.model + o.channel + i,
              cells: [
                <span className="mono text-muted" key="m">{o.model}</span>,
                <span key="ch">{o.channel}</span>,
                <span className="tabular" key="op">${o.ourPrice.toLocaleString(undefined, { maximumFractionDigits: 2 })}</span>,
                <span className="tabular text-muted" key="bc">
                  {o.cheapestHealthy !== null ? `$${o.cheapestHealthy.toLocaleString(undefined, { maximumFractionDigits: 2 })}` : "—"}
                </span>,
                <span className="tabular text-muted" key="or">{o.ourRank !== null ? `#${o.ourRank}` : "—"}</span>,
                <span className="tabular text-muted" key="vol">
                  {o.volume24hUsd !== null ? `$${o.volume24hUsd.toLocaleString(undefined, { maximumFractionDigits: 0 })}` : "—"}
                </span>,
              ],
            }))}
          />
        </Section>

        {/* Harvests */}
        <Section>
          <CardHeading>Harvests</CardHeading>
          <Table
            cols={["When", "USDC in", "DIEM out", "Tx"]}
            grid="grid-cols-[110px_1fr_1fr_90px]"
            isLoading={isLoading}
            empty="No harvests yet."
            rows={harvests.map((h) => ({
              key: h.txHash,
              cells: [
                <span className="text-muted tabular" key="t">{timeAgo(h.timestamp)}</span>,
                <span className="tabular" key="u">${formatUsdc(h.usdcIn)}</span>,
                <span className="tabular text-positive" key="d">+{formatDiem(h.diemOut, 6)}</span>,
                <TxLink hash={h.txHash} key="x" />,
              ],
            }))}
          />
        </Section>

        {/* Deposits */}
        <Section>
          <CardHeading>Deposits</CardHeading>
          <Table
            cols={["When", "Owner", "DIEM in", "Tx"]}
            grid="grid-cols-[110px_1fr_1fr_90px]"
            isLoading={isLoading}
            empty="No deposits yet."
            rows={deposits.map((d) => ({
              key: d.txHash + d.owner,
              cells: [
                <span className="text-muted tabular" key="t">{timeAgo(d.timestamp)}</span>,
                <span className="mono text-muted" key="o">{shortAddress(d.owner)}</span>,
                <span className="tabular text-positive" key="a">+{formatDiem(d.assets, 4)}</span>,
                <TxLink hash={d.txHash} key="x" />,
              ],
            }))}
          />
        </Section>

        {/* Redemption lifecycle */}
        <Section>
          <CardHeading>Redemption lifecycle</CardHeading>
          <p className="text-2xs text-subtle mb-4 max-w-[60ch]">
            Requests, batch flushes, unstakes (drained), and claims — the async
            redemption path, newest first.
          </p>
          <Table
            cols={["When", "Event", "Batch", "Amount", "Tx"]}
            grid="grid-cols-[110px_1fr_70px_1fr_90px]"
            minWidth="560px"
            isLoading={isLoading}
            empty="No redemption activity yet."
            rows={mergeLifecycle(redeemRequests, lifecycle).map((r) => ({
              key: r.key,
              cells: [
                <span className="text-muted tabular" key="t">{timeAgo(r.timestamp)}</span>,
                <span key="e">{r.label}</span>,
                <span className="tabular text-muted" key="b">#{r.batchId}</span>,
                <span className="tabular" key="a">{formatDiem(r.amount, 4)} DIEM</span>,
                <TxLink hash={r.txHash} key="x" />,
              ],
            }))}
          />
        </Section>
      </main>

      <Footer />
    </>
  );
}

// ─── small presentational helpers ────────────────────────────────────────────

/// Honest empty-state copy for the off-chain feed tables. "offline" means the
/// backend hasn't published /stats.json yet; "live" with zero rows means it
/// published but had nothing for this table.
function feedEmptyCopy(status: FeedStatus, what: string): string {
  return status === "offline"
    ? `Feed coming online — the backend hasn't published ${what} yet.`
    : `No ${what} in the latest feed.`;
}

const TIME_WINDOWS: { label: string; value: TimeWindow }[] = [
  { label: "24h", value: "24h" },
  { label: "7d", value: "7d" },
  { label: "30d", value: "30d" },
  { label: "All", value: "all" },
];

function WindowSelector({
  value,
  onChange,
}: {
  value: TimeWindow;
  onChange: (w: TimeWindow) => void;
}) {
  return (
    <div className="flex gap-1 shrink-0">
      {TIME_WINDOWS.map((w) => (
        <button
          key={w.value}
          onClick={() => onChange(w.value)}
          className={[
            "text-2xs uppercase tracking-label px-2 py-1 border transition-colors",
            value === w.value
              ? "border-text text-text"
              : "border-border text-muted hover:border-text hover:text-text",
          ].join(" ")}
        >
          {w.label}
        </button>
      ))}
    </div>
  );
}

type Row = { key: string; cells: React.ReactNode[] };

function Table({
  cols,
  grid,
  rows,
  isLoading,
  empty,
  minWidth,
}: {
  cols: string[];
  grid: string;
  rows: Row[];
  isLoading: boolean;
  empty: string;
  /// Optional min content width. Wide tables set this so they scroll
  /// horizontally on mobile instead of crushing their columns.
  minWidth?: string;
}) {
  return (
    <div className="overflow-x-auto -mx-6 px-6 md:mx-0 md:px-0">
      <div style={minWidth ? { minWidth } : undefined}>
        <div className={`grid ${grid} gap-4 text-2xs text-muted uppercase tracking-label pb-2 border-b border-border`}>
          {cols.map((c, i) => (
            <div key={c} className={i === cols.length - 1 ? "text-right" : ""}>
              {c}
            </div>
          ))}
        </div>
        {isLoading ? (
          <div className="text-sm text-subtle py-6">Loading…</div>
        ) : rows.length === 0 ? (
          <div className="text-sm text-subtle py-6">{empty}</div>
        ) : (
          rows.slice(0, 25).map((r) => (
            <div
              key={r.key}
              className={`grid ${grid} gap-4 py-[10px] text-sm items-center border-b border-border last:border-b-0`}
            >
              {r.cells.map((cell, i) => (
                <div key={i} className={i === r.cells.length - 1 ? "text-right" : ""}>
                  {cell}
                </div>
              ))}
            </div>
          ))
        )}
      </div>
    </div>
  );
}

function TxLink({ hash }: { hash: `0x${string}` }) {
  return (
    <a
      href={`https://basescan.org/tx/${hash}`}
      target="_blank"
      rel="noreferrer"
      className="mono text-muted hover:text-text transition-colors"
    >
      {shortAddress(hash)}
    </a>
  );
}

type MergedRow = {
  key: string;
  timestamp?: number;
  label: string;
  batchId: number;
  amount: bigint;
  txHash: `0x${string}`;
  block: bigint;
};

function mergeLifecycle(
  requests: import("@/lib/hooks").RedeemRequestEvent[],
  lifecycle: import("@/lib/hooks").BatchLifecycleEvent[],
): MergedRow[] {
  const rows: MergedRow[] = [
    ...requests.map((r) => ({
      key: "req" + r.txHash + r.batchId,
      timestamp: r.timestamp,
      label: "Requested",
      batchId: r.batchId,
      amount: r.assets,
      txHash: r.txHash,
      block: r.blockNumber,
    })),
    ...lifecycle.map((e) => ({
      key: e.kind + e.txHash + e.batchId,
      timestamp: e.timestamp,
      label: e.kind === "flushed" ? "Flushed" : e.kind === "drained" ? "Unstaked" : "Claimed",
      batchId: e.batchId,
      amount: e.amount,
      txHash: e.txHash,
      block: e.blockNumber,
    })),
  ];
  return rows.sort((a, b) => Number(b.block - a.block));
}

function timeAgo(ts: number | undefined): string {
  if (ts === undefined) return "—";
  const seconds = Math.floor(Date.now() / 1000) - ts;
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}
