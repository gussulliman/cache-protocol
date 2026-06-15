"use client";

import { useMemo } from "react";
import type { TvlPoint } from "@/lib/hooks";
import { formatDiem } from "@/lib/format";

/// Hand-rolled SVG line chart for the reconstructed TVL series. No chart
/// library — the data is a simple monotonic-ish series and a polyline with a
/// soft area fill reads cleanly in the puttowork hairline aesthetic.
///
/// Renders nothing meaningful for <2 points (returns an empty-state hint).
const W = 720;
const H = 220;
const PAD = { top: 16, right: 8, bottom: 22, left: 8 };

export function TvlChart({ points }: { points: TvlPoint[] }) {
  const geom = useMemo(() => {
    if (points.length < 2) return null;
    const xs = points.map((p) => p.timestamp);
    const ys = points.map((p) => Number(p.tvl) / 1e18); // DIEM units
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = 0; // anchor to zero so growth is honest
    const maxY = Math.max(...ys) * 1.08 || 1;

    const innerW = W - PAD.left - PAD.right;
    const innerH = H - PAD.top - PAD.bottom;
    const sx = (x: number) =>
      PAD.left + (maxX === minX ? 0 : ((x - minX) / (maxX - minX)) * innerW);
    const sy = (y: number) =>
      PAD.top + innerH - (maxY === minY ? 0 : ((y - minY) / (maxY - minY)) * innerH);

    const line = points.map((p, i) => `${i === 0 ? "M" : "L"} ${sx(p.timestamp).toFixed(2)} ${sy(Number(p.tvl) / 1e18).toFixed(2)}`).join(" ");
    const area =
      `M ${sx(points[0].timestamp).toFixed(2)} ${(H - PAD.bottom).toFixed(2)} ` +
      points.map((p) => `L ${sx(p.timestamp).toFixed(2)} ${sy(Number(p.tvl) / 1e18).toFixed(2)}`).join(" ") +
      ` L ${sx(points[points.length - 1].timestamp).toFixed(2)} ${(H - PAD.bottom).toFixed(2)} Z`;

    return { line, area, maxY, minX, maxX };
  }, [points]);

  if (!geom) {
    return (
      <div className="text-sm text-subtle py-10">
        Not enough activity yet to chart TVL over time.
      </div>
    );
  }

  const last = points[points.length - 1];
  const fmtDate = (ts: number) =>
    new Date(ts * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" });

  return (
    <div>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full h-auto"
        role="img"
        aria-label="Vault TVL over time"
        preserveAspectRatio="none"
      >
        <path d={geom.area} fill="currentColor" className="text-positive/10" />
        <path
          d={geom.line}
          fill="none"
          stroke="currentColor"
          strokeWidth={1.5}
          className="text-positive"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
      <div className="flex justify-between text-2xs text-subtle uppercase tracking-label mt-1">
        <span>{fmtDate(geom.minX)}</span>
        <span>
          peak ≈ {geom.maxY.toLocaleString(undefined, { maximumFractionDigits: 2 })} DIEM
          {" · "}now {formatDiem(last.tvl, 2)} DIEM
        </span>
        <span>{fmtDate(geom.maxX)}</span>
      </div>
    </div>
  );
}
