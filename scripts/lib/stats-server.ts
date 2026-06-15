/**
 * Stats feed HTTP server — serves the dashboard's off-chain feed from the
 * long-lived cron process.
 *
 *   GET /stats.json — {generatedAt, decisions (last 100, newest first), offers}
 *                     CORS `*` (the dashboard fetches cross-origin from Vercel)
 *                     + Cache-Control so refreshes don't hammer the box.
 *   GET /health     — "ok" (Railway healthcheck / human poke).
 *
 * Reads the `.stats/` files written by pricer.ts (see lib/stats-store.ts for
 * why files: the pricer runs as a spawned child process, the server in the
 * cron parent). Reads happen per-request so the feed reflects the latest
 * pricer run without any IPC.
 *
 * Best-effort by design (mirrors cache-antseed-node's health endpoint): a
 * port conflict or listener error logs a warning and the crons keep running —
 * the feed is observability, never load-bearing.
 *
 * Deliberately does NOT import lib/env.js: cron.ts validates env lazily per
 * spawned script, and the feed server must come up even with broken env.
 */
import {serve, type ServerType} from "@hono/node-server";
import {Hono} from "hono";
import {readDecisions, readOffersSnapshot, resolveStatsDir} from "./stats-store.js";

/** Max decision rows served — matches the dashboard's "last 100" table cap. */
export const SERVED_DECISIONS = 100;

/** Build the Hono app (exported separately so tests can app.request() it). */
export function buildStatsApp(dir?: string): Hono {
    const app = new Hono();

    app.get("/health", (c) => c.text("ok"));

    app.get("/stats.json", (c) => {
        const statsDir = dir ?? resolveStatsDir();
        const snapshot = readOffersSnapshot(statsDir);
        c.header("Access-Control-Allow-Origin", "*");
        c.header("Cache-Control", "public, max-age=60");
        // 200 with empty arrays once the service is up: "live with zero rows"
        // is the dashboard's honest state for a feed that exists but hasn't
        // recorded anything yet (web/lib/stats.ts treats non-OK as offline).
        return c.json({
            generatedAt: Math.floor(Date.now() / 1000),
            decisions: readDecisions(SERVED_DECISIONS, statsDir),
            offers: snapshot?.offers ?? [],
        });
    });

    return app;
}

/**
 * Start the listener. PORT comes from Railway (default 8787 locally). Errors —
 * sync or async (EADDRINUSE arrives via the 'error' event) — only warn; a feed
 * outage must never take down the schedulers.
 *
 * Returns the server handle (undefined if startup threw) so the integration
 * test can boot on an ephemeral port and close it; cron.ts ignores it.
 */
export function startStatsServer(
    port = Number(process.env.PORT ?? 8787),
    onListen?: (port: number) => void,
): ServerType | undefined {
    try {
        const server = serve({fetch: buildStatsApp().fetch, port}, (info) => {
            console.log(`  ✓ stats feed on :${info.port} (/stats.json, /health)`);
            onListen?.(info.port);
        });
        server.on("error", (e) => {
            console.warn(`  ⚠ stats feed unavailable: ${(e as Error).message}`);
        });
        return server;
    } catch (e) {
        console.warn(`  ⚠ stats feed failed to start: ${(e as Error).message}`);
        return undefined;
    }
}
