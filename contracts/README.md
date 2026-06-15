# cache. — contracts

Foundry workspace for the cache. protocol on Base mainnet.

- **`src/DiemVault.sol`** — ERC-4626 vault over DIEM with async (batched)
  redemptions and ERC-1271 signing (so the vault can authenticate to Venice).
  Keeper-gated `harvest()` swaps USDC → DIEM on Aerodrome SlipStream with an
  on-chain slippage floor (1%, hard-capped at 5%). Safe-owned, no admin escape
  hatch, `renounceOwnership` disabled.
- **`src/CacheSellerDelegation.sol`** — AntSeed seller façade. USDC routes
  atomically into the immutable vault; the operator-fee switch is hard-zeroed at
  deploy and can only be raised behind a 5% cap and a 7-day timelock.
- **`src/CacheUsageLogger.sol`** — weekly on-chain Merkle attestation of HYBRID
  inference usage, with an emergency `revokePublisher`.

## Build & test

Dependencies are not vendored — install them first (versions match this repo):

```bash
forge install foundry-rs/forge-std OpenZeppelin/openzeppelin-contracts@v5.6.1
forge build
forge test --fork-url https://mainnet.base.org    # the suite forks Base mainnet
```

`slither.config.json` is included for static analysis (`slither .`). See
[`SECURITY.md`](./SECURITY.md) for the risk model, and the live
[`/contracts`](https://cache.puttowork.co/contracts) page for the full annotated
address list.
