/**
 * HTTP route tests for GET /v1/models.
 *
 * Drives the Hono router in-process via `app.fetch(new Request(...))`. With an
 * empty veniceApiKey, listModels() returns the deterministic offline stub, so
 * the catalogue path is exercised without any network call.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server.js';
import { Ledger } from '../lib/ledger.js';
import { NonceStore } from '../lib/auth.js';
import { loadConfig } from '../lib/env.js';
import { hashApiKey } from '../lib/crypto.js';
import type { Vault } from '../lib/vault.js';
import type { AppDeps } from '../lib/context.js';

const DEPOSITOR = '0x00000000000000000000000000000000000000aa';
const API_KEY = 'cache_sk_testkeytestkeytestkeytestkeytestkey';

function fakeVault(): Vault {
  return {
    async blockAtEpochStart() {
      return 1n;
    },
    async vDiemBalance() {
      return 1n;
    },
    async totalVDiemSupply() {
      return 1n;
    },
    async vaultAllowanceForEpoch() {
      return 1;
    },
  } as unknown as Vault;
}

function buildTestApp() {
  const cfg = loadConfig({ veniceApiKey: '', ledgerDbPath: ':memory:' });
  const ledger = new Ledger(':memory:');
  const deps: AppDeps = {
    cfg,
    ledger,
    vault: fakeVault(),
    nonceStore: new NonceStore(60_000),
  };
  ledger.insertApiKey(hashApiKey(API_KEY), DEPOSITOR, 1000);
  return createApp(deps);
}

function get(app: ReturnType<typeof createApp>, auth?: string): Promise<Response> {
  const headers: Record<string, string> = {};
  if (auth) headers.authorization = auth;
  return app.fetch(new Request('http://local/v1/models', { method: 'GET', headers }));
}

test('GET /v1/models returns an OpenAI-style list with a valid key', async () => {
  const app = buildTestApp();
  const res = await get(app, `Bearer ${API_KEY}`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { object: string; data: Array<{ id: string }> };
  assert.equal(body.object, 'list');
  assert.ok(Array.isArray(body.data));
  assert.ok(body.data.length > 0);
  assert.ok(body.data.every((m) => typeof m.id === 'string'));
});

test('GET /v1/models rejects a missing bearer token (401)', async () => {
  const app = buildTestApp();
  const res = await get(app);
  assert.equal(res.status, 401);
});

test('GET /v1/models rejects an unknown key (401)', async () => {
  const app = buildTestApp();
  const res = await get(app, 'Bearer cache_sk_not_a_real_key_000000000000000');
  assert.equal(res.status, 401);
});
