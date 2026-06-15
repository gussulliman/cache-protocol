/**
 * GET /v1/models — OpenAI-compatible model catalogue (Venice text models).
 *
 * Mirrors OpenAI's /v1/models so any OpenAI-compatible client (Cursor,
 * OpenWebUI, the OpenAI SDK) can auto-populate its model picker against the
 * proxy instead of making the user hand-type a model id. Bearer-authenticated
 * like the rest of the API; the catalogue is identical for every depositor, so
 * it is not depositor-scoped (and never touches the quota ledger).
 */

import { Hono } from 'hono';
import type { AppDeps } from '../lib/context.js';
import { hashApiKey, parseBearer } from '../lib/crypto.js';
import { listModels } from '../lib/venice.js';

export function createModelsRoutes(deps: AppDeps): Hono {
  const app = new Hono();
  const { cfg, ledger } = deps;

  app.get('/v1/models', async (c) => {
    const token = parseBearer(c.req.header('authorization'));
    if (!token) return c.json({ error: 'missing bearer token' }, 401);

    const depositor = ledger.resolveDepositor(hashApiKey(token));
    if (!depositor) return c.json({ error: 'invalid or revoked API key' }, 401);

    const { status, payload } = await listModels(cfg);
    if (status !== 200) {
      return c.json({ error: 'upstream model list unavailable', upstream_status: status }, 502);
    }
    return c.json(payload);
  });

  return app;
}
