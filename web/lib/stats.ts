"use client";

import { useEffect, useState } from "react";

/// ─── Off-chain stats feed ──────────────────────────────────────────────────
///
/// The pricer-decisions and active-offers tables are populated by the off-chain
/// backend, not the chain. That backend publishes a static `/stats.json` to the
/// site's public root. Until it does, the file 404s and the dashboard shows an
/// honest "feed coming online" empty state — never fabricated rows.
///
/// This module is intentionally chain-free (no wagmi/viem imports) so it can be
/// unit-tested with nothing more than a stubbed `fetch`.

/// A single pricer decision row.
export type PricerDecision = {
  /// Seconds since epoch when the decision was made.
  timestamp: number;
  /// Model identifier (e.g. "gpt-4o", "claude-3-5-sonnet").
  model: string;
  /// Distribution channel (e.g. "surplus", "carpe-diem").
  channel: string;
  /// Target price in USD per 1 million input tokens.
  targetInput: number;
  /// 25th-percentile reference price from the market snapshot.
  referenceP25: number;
  /// Number of offers that constituted the P25 sample.
  p25Count: number;
  /// Whether the floor price constraint was the binding constraint.
  floorHit: boolean;
  /// Fractional change from the previous target (e.g. -0.03 = −3 %).
  changeFrac: number;
};

/// A live offer row as seen in the distribution channels.
export type ActiveOffer = {
  /// Model identifier.
  model: string;
  /// Which distribution channel this offer lives in.
  channel: string;
  /// Our current listed price (USD per 1 M input tokens).
  ourPrice: number;
  /// Cheapest healthy competitor at query time, or null if unavailable.
  cheapestHealthy: number | null;
  /// Our rank among all offers for this model/channel, or null if unavailable.
  ourRank: number | null;
  /// Estimated 24-hour traded volume for this model (USD), or null if unavailable.
  volume24hUsd: number | null;
};

/// Shape of the published `/stats.json`. All fields optional so a partial feed
/// degrades gracefully rather than throwing.
export type StatsFeedDocument = {
  /// Seconds since epoch the feed was generated.
  generatedAt?: number;
  decisions?: PricerDecision[];
  offers?: ActiveOffer[];
};

/// Feed lifecycle:
///  - "loading" — the fetch is in flight
///  - "live"    — `/stats.json` was served and parsed
///  - "offline" — the file 404s (or any fetch/parse error); the backend hasn't
///                published yet. The tables render their "feed coming online"
///                empty state.
export type FeedStatus = "loading" | "live" | "offline";

export type StatsFeed = {
  status: FeedStatus;
  decisions: PricerDecision[];
  offers: ActiveOffer[];
  generatedAt?: number;
};

/// Where the backend publishes the feed: the cron service's public URL via
/// NEXT_PUBLIC_STATS_FEED_URL (CORS-open, cache 60s), else same-origin.
export const STATS_FEED_URL = process.env.NEXT_PUBLIC_STATS_FEED_URL || "/stats.json";

/// Fetch `/stats.json` once on mount and expose it as `{ status, decisions,
/// offers }`. A 404 (the backend hasn't published yet) or any network/parse
/// error resolves to `status: "offline"` with empty arrays — the dashboard
/// shows a clean empty state rather than inventing rows.
export function useStatsFeed(): StatsFeed {
  const [feed, setFeed] = useState<StatsFeed>({
    status: "loading",
    decisions: [],
    offers: [],
  });

  useEffect(() => {
    let cancelled = false;

    (async () => {
      try {
        const res = await fetch(STATS_FEED_URL, { cache: "no-store" });
        if (!res.ok) {
          // 404 until the backend publishes — treat as a clean offline feed.
          if (!cancelled) setFeed({ status: "offline", decisions: [], offers: [] });
          return;
        }
        const data = (await res.json()) as StatsFeedDocument;
        if (!cancelled) {
          setFeed({
            status: "live",
            decisions: Array.isArray(data.decisions) ? data.decisions : [],
            offers: Array.isArray(data.offers) ? data.offers : [],
            generatedAt: data.generatedAt,
          });
        }
      } catch {
        // Network error, malformed JSON, no file in dev — all "offline".
        if (!cancelled) setFeed({ status: "offline", decisions: [], offers: [] });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  return feed;
}
