import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { useStatsFeed, STATS_FEED_URL } from "@/lib/stats";

/// Unit tests for the off-chain stats feed. The dashboard's pricer-decisions and
/// active-offers tables read /stats.json; until the backend publishes it the
/// file 404s and the tables must show an honest empty state — never fake rows.
/// These tests pin the three outcomes: 404 → offline, 200 → live, throw →
/// offline. No chain, no wagmi (the hook is deliberately fetch-only).

const realFetch = global.fetch;

function mockFetch(impl: () => Promise<Response>) {
  global.fetch = vi.fn(impl) as unknown as typeof fetch;
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  global.fetch = realFetch;
});

describe("useStatsFeed", () => {
  it("starts in the loading state before the fetch resolves", () => {
    mockFetch(() => new Promise(() => {})); // never resolves
    const { result } = renderHook(() => useStatsFeed());
    expect(result.current.status).toBe("loading");
    expect(result.current.decisions).toEqual([]);
    expect(result.current.offers).toEqual([]);
  });

  it("falls back to an offline feed when /stats.json 404s", async () => {
    mockFetch(async () => new Response("not found", { status: 404 }));
    const { result } = renderHook(() => useStatsFeed());

    await waitFor(() => expect(result.current.status).toBe("offline"));
    expect(result.current.decisions).toEqual([]);
    expect(result.current.offers).toEqual([]);
    expect(global.fetch).toHaveBeenCalledWith(STATS_FEED_URL, { cache: "no-store" });
  });

  it("parses a live feed with decisions and offers when the file is served", async () => {
    const doc = {
      generatedAt: 1_700_000_000,
      decisions: [
        {
          timestamp: 1_700_000_000,
          model: "gpt-4o",
          channel: "surplus",
          targetInput: 2.5,
          referenceP25: 2.4,
          p25Count: 12,
          floorHit: false,
          changeFrac: -0.03,
        },
      ],
      offers: [
        {
          model: "gpt-4o",
          channel: "surplus",
          ourPrice: 2.5,
          cheapestHealthy: 2.3,
          ourRank: 2,
          volume24hUsd: 1234,
        },
      ],
    };
    mockFetch(async () => new Response(JSON.stringify(doc), { status: 200 }));
    const { result } = renderHook(() => useStatsFeed());

    await waitFor(() => expect(result.current.status).toBe("live"));
    expect(result.current.decisions).toHaveLength(1);
    expect(result.current.offers).toHaveLength(1);
    expect(result.current.generatedAt).toBe(1_700_000_000);
    expect(result.current.decisions[0].model).toBe("gpt-4o");
  });

  it("treats a network/parse error as an offline feed", async () => {
    mockFetch(async () => {
      throw new Error("network down");
    });
    const { result } = renderHook(() => useStatsFeed());

    await waitFor(() => expect(result.current.status).toBe("offline"));
    expect(result.current.decisions).toEqual([]);
  });

  it("tolerates a feed missing the decisions/offers arrays", async () => {
    mockFetch(async () => new Response(JSON.stringify({ generatedAt: 1 }), { status: 200 }));
    const { result } = renderHook(() => useStatsFeed());

    await waitFor(() => expect(result.current.status).toBe("live"));
    expect(result.current.decisions).toEqual([]);
    expect(result.current.offers).toEqual([]);
  });
});
