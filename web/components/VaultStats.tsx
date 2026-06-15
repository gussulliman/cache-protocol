"use client";

import { useAccount } from "wagmi";
import {
  useConvertToAssets,
  useDiemUsdPrice,
  useHarvestEvents,
  useUserPosition,
  useVaultStats,
} from "@/lib/hooks";
import { formatDiem, formatUsd } from "@/lib/format";
import { Stat } from "./ui/Stat";
import { Skeleton } from "./ui/Skeleton";

/// Top-of-page summary strip. No outer frame in the puttowork-aligned look —
/// just four sparse stats laid out in a grid. The page wraps this section
/// in a hairline top border at section-divider granularity.
export function VaultStats() {
  const { isConnected } = useAccount();
  const { totalAssets, depositCap, shareRate } = useVaultStats();
  const { vaultShares } = useUserPosition();
  const { data: positionAssets } = useConvertToAssets(vaultShares);
  const { events: harvests, isLoading: harvestsLoading } = useHarvestEvents();
  const { price: diemUsd } = useDiemUsdPrice();

  // ─── TVL ───────────────────────────────────────────────────────────────
  const tvlValue =
    totalAssets === undefined ? (
      <Skeleton width="140px" />
    ) : (
      <>
        {formatDiem(totalAssets, 2)}
        <span className="text-subtle text-xl ml-2">DIEM</span>
      </>
    );
  const tvlDelta =
    totalAssets === undefined || diemUsd === undefined ? (
      <Skeleton width="80px" />
    ) : (
      `≈ ${formatUsd(
        Number(formatDiem(totalAssets, 4).replace(/,/g, "")) * diemUsd,
        0,
      )}`
    );

  // ─── APY (30d realized) ────────────────────────────────────────────────
  const apyValue = (() => {
    if (harvestsLoading || totalAssets === undefined) return <Skeleton width="80px" />;
    if (totalAssets === 0n) return "—";

    const now = Math.floor(Date.now() / 1000);
    const windowStart = now - 30 * 86400;
    const inWindow = harvests.filter(
      (h) => h.timestamp !== undefined && h.timestamp >= windowStart,
    );
    if (inWindow.length === 0) return "—";

    const harvested = inWindow.reduce((acc, h) => acc + h.diemOut, 0n);
    const oldestTs = Math.min(...inWindow.map((h) => h.timestamp as number));
    const spanDays = Math.max(1, Math.min(30, (now - oldestTs) / 86400));

    const ratio18 = (harvested * 10n ** 18n) / totalAssets;
    const ratio = Number(ratio18) / 1e18;
    const apy = (ratio / spanDays) * 365;

    return `${(apy * 100).toFixed(1)}%`;
  })();

  // ─── Deposit cap ───────────────────────────────────────────────────────
  const capValue =
    depositCap === undefined ? (
      <Skeleton width="120px" />
    ) : depositCap > 0n ? (
      <>
        {formatDiem(depositCap, 0)}
        <span className="text-subtle text-xl ml-2">DIEM</span>
      </>
    ) : (
      "uncapped"
    );

  // ─── Share rate (delta under TVL) ──────────────────────────────────────
  const shareRateLine =
    shareRate === undefined ? (
      <Skeleton width="60px" />
    ) : (
      `share rate ${shareRate.toFixed(4)}`
    );

  const tvlDeltaCombined = (
    <span className="inline-flex items-center gap-2">
      {tvlDelta}
      <span className="text-faint">·</span>
      {shareRateLine}
    </span>
  );

  // ─── Your position ─────────────────────────────────────────────────────
  let yourPosValue: React.ReactNode;
  let yourPosDelta: React.ReactNode;

  if (!isConnected) {
    yourPosValue = "—";
    yourPosDelta = "connect wallet";
  } else if (vaultShares === undefined) {
    yourPosValue = <Skeleton width="140px" />;
    yourPosDelta = <Skeleton width="60px" />;
  } else if (positionAssets === undefined) {
    if (vaultShares === 0n) {
      yourPosValue = (
        <>
          {formatDiem(0n, 2)}
          <span className="text-subtle text-xl ml-2">DIEM</span>
        </>
      );
      yourPosDelta = `≈ ${formatUsd(0, 2)}`;
    } else {
      yourPosValue = <Skeleton width="140px" />;
      yourPosDelta = <Skeleton width="60px" />;
    }
  } else {
    yourPosValue = (
      <>
        {formatDiem(positionAssets, 2)}
        <span className="text-subtle text-xl ml-2">DIEM</span>
      </>
    );
    yourPosDelta =
      diemUsd === undefined ? (
        <Skeleton width="60px" />
      ) : (
        `≈ ${formatUsd(
          Number(formatDiem(positionAssets, 6).replace(/,/g, "")) * diemUsd,
          2,
        )}`
      );
  }

  return (
    <div className="grid grid-cols-2 md:grid-cols-4 gap-x-8 gap-y-2">
      <Stat label="TVL" value={tvlValue} delta={tvlDeltaCombined} />
      <Stat label="APY (30d realized)" value={apyValue} />
      <Stat label="Deposit cap" value={capValue} />
      <Stat label="Your position" value={yourPosValue} delta={yourPosDelta} />
    </div>
  );
}
