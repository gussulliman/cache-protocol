// GET /api/onchain-stats — the dashboard's on-chain activity, scanned
// server-side (see lib/onchain-scan.ts for why this moved off the client).
//
// Caching: the task is "run the scan ~once a minute, total, regardless of
// visitors". Two layers deliver that:
//   1. `Cache-Control: s-maxage=60, stale-while-revalidate=300` — on Vercel
//      the CDN serves the cached body for 60s, then serves stale (up to 5
//      more minutes) while revalidating in the background. This is the
//      documented equivalent of `export const revalidate = 60` for route
//      handlers, chosen over the export because a statically-cached handler
//      would also run the scan at `next build` time — making builds depend on
//      flaky public RPCs, which is the exact failure mode this route exists
//      to escape.
//   2. A module-level in-memory cache (+ in-flight dedupe) covers warm
//      instances and self-hosted/dev where no CDN sits in front.
//
// Failure: all-or-nothing. A chunk that fails on every RPC endpoint 503s the
// whole response (no-store, so CDNs keep serving the last good body within
// the SWR window) — partial data rendering as "no activity" is the bug class
// this route kills.

import { scanOnchainStats } from "@/lib/onchain-scan";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/// The scan typically completes in single-digit seconds; 60 leaves room for a
/// pathological retry/fallback cascade instead of a mid-scan lambda kill.
export const maxDuration = 60;

const CACHE_TTL_MS = 60_000;

const OK_HEADERS = {
  "content-type": "application/json",
  "cache-control": "public, s-maxage=60, stale-while-revalidate=300",
} as const;

let cached: { at: number; body: string } | null = null;
let inFlight: Promise<string> | null = null;

export async function GET(): Promise<Response> {
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return new Response(cached.body, { headers: OK_HEADERS });
  }

  // Concurrent requests on a cold/expired instance share one scan.
  if (!inFlight) {
    inFlight = scanOnchainStats()
      .then((payload) => {
        const body = JSON.stringify(payload);
        cached = { at: Date.now(), body };
        return body;
      })
      .finally(() => {
        inFlight = null;
      });
  }

  try {
    const body = await inFlight;
    return new Response(body, { headers: OK_HEADERS });
  } catch (e) {
    console.error("[onchain-stats] scan failed:", e);
    return new Response(
      JSON.stringify({ error: "on-chain scan failed on all RPC endpoints; retry shortly" }),
      {
        status: 503,
        headers: {
          "content-type": "application/json",
          "cache-control": "no-store",
          "retry-after": "30",
        },
      },
    );
  }
}
