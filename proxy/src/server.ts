/**
 * cache. HYBRID proxy — HTTP entrypoint.
 *
 * Mounts the three v1 routes on a Hono app and serves via @hono/node-server.
 * All dependencies (config, ledger, vault, nonce store) are built once and
 * injected, so the same `createApp` is used by tests against an in-memory db.
 *
 * Local-only in v0 — see Hard Constraints in the sprint spec.
 */

import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { serve } from '@hono/node-server';
import { buildDeps, type AppDeps } from './lib/context.js';
import { createSetupRoutes } from './routes/setup.js';
import { createCompletionsRoutes } from './routes/completions.js';
import { createAccountRoutes } from './routes/account.js';
import { createModelsRoutes } from './routes/models.js';

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();

  // The dapp calls us cross-origin (Vercel → Railway). Bearer auth, no
  // cookies, so reflecting the configured origins is safe.
  const raw = deps.cfg.corsOrigins.trim();
  app.use(
    '*',
    cors({
      origin: raw === '*' ? '*' : raw.split(',').map((o) => o.trim()).filter(Boolean),
      allowMethods: ['GET', 'POST', 'OPTIONS'],
      allowHeaders: ['Content-Type', 'Authorization'],
      maxAge: 86400,
    }),
  );

  app.get('/health', (c) => c.json({ ok: true, service: 'cache-proxy', version: '0.1.0' }));

  app.route('/', createSetupRoutes(deps));
  app.route('/', createCompletionsRoutes(deps));
  app.route('/', createAccountRoutes(deps));
  app.route('/', createModelsRoutes(deps));

  return app;
}

// Start the server only when run directly (not when imported by tests).
const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const deps = buildDeps();
  const app = createApp(deps);
  const port = deps.cfg.port;
  serve({ fetch: app.fetch, port }, (info) => {
    const mode = deps.cfg.veniceApiKey ? 'LIVE Venice upstream' : 'OFFLINE stub upstream (no Venice key)';
    // eslint-disable-next-line no-console
    console.log(`cache-proxy listening on http://localhost:${info.port} — ${mode}`);
  });
}
