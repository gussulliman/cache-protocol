/**
 * Shared application dependencies, wired once at startup and injected into the
 * route factories. Keeping construction here (rather than module-level
 * singletons) lets tests build an isolated in-memory stack.
 */

import { loadConfig, type ProxyConfig } from './env.js';
import { Ledger } from './ledger.js';
import { Vault } from './vault.js';
import { NonceStore } from './auth.js';

export interface AppDeps {
  cfg: ProxyConfig;
  ledger: Ledger;
  vault: Vault;
  nonceStore: NonceStore;
}

export function buildDeps(overrides: Partial<ProxyConfig> = {}): AppDeps {
  const cfg = loadConfig(overrides);
  const ledger = new Ledger(cfg.ledgerDbPath);
  const vault = new Vault(cfg);
  const nonceStore = new NonceStore(cfg.siweNonceTtlMin * 60_000);
  return { cfg, ledger, vault, nonceStore };
}
