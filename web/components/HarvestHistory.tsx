"use client";

import { CardHeading } from "./ui/Card";
import { Skeleton } from "./ui/Skeleton";
import { useHarvestEvents } from "@/lib/hooks";
import { VAULT_IS_CONFIGURED } from "@/lib/wagmi";
import { formatDiem, formatUsdc, shortAddress } from "@/lib/format";

/// Recent harvests — table-of-rows, no card frame. The parent section
/// supplies the hairline top border.
export function HarvestHistory() {
  const { events, isLoading } = useHarvestEvents();

  if (!VAULT_IS_CONFIGURED) {
    return (
      <div>
        <CardHeading>Harvest history</CardHeading>
        <div className="text-sm text-muted">Vault not configured.</div>
      </div>
    );
  }

  const rows = events.slice(0, 10);

  return (
    <div>
      <CardHeading>Harvest history</CardHeading>
      <div className="grid grid-cols-[90px_1fr_1fr_100px] gap-4 text-2xs text-muted uppercase tracking-label pb-2 border-b border-border">
        <div>When</div>
        <div>USDC in</div>
        <div>DIEM out</div>
        <div className="text-right">Tx</div>
      </div>
      {isLoading ? (
        <SkeletonRows />
      ) : rows.length === 0 ? (
        <div className="text-sm text-subtle py-6">No harvests yet.</div>
      ) : (
        rows.map((e) => (
          <div
            key={e.txHash}
            className="grid grid-cols-[90px_1fr_1fr_100px] gap-4 py-[10px] text-sm items-center border-b border-border last:border-b-0"
          >
            <div className="text-muted tabular">{timeAgo(e.timestamp)}</div>
            <div className="tabular">${formatUsdc(e.usdcIn)}</div>
            <div className="tabular text-text">+{formatDiem(e.diemOut, 6)} DIEM</div>
            <div className="text-muted text-right">
              <a
                href={`https://basescan.org/tx/${e.txHash}`}
                target="_blank"
                rel="noreferrer"
                className="mono hover:text-text transition-colors"
              >
                {shortAddress(e.txHash)}
              </a>
            </div>
          </div>
        ))
      )}
    </div>
  );
}

function SkeletonRows() {
  return (
    <>
      {[0, 1, 2, 3].map((i) => (
        <div
          key={i}
          className="grid grid-cols-[90px_1fr_1fr_100px] gap-4 py-[10px] text-sm items-center border-b border-border last:border-b-0"
        >
          <div><Skeleton width="60px" height="13px" /></div>
          <div><Skeleton width="70px" height="13px" /></div>
          <div><Skeleton width="120px" height="13px" /></div>
          <div className="text-right"><Skeleton width="80px" height="13px" /></div>
        </div>
      ))}
    </>
  );
}

function timeAgo(ts: number | undefined): string {
  if (ts === undefined) return "—";
  const seconds = Math.floor(Date.now() / 1000) - ts;
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}
