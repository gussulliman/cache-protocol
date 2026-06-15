---
sidebar_position: 2
title: How it works
---

# How cache. works

## The vault

cache. is built on **DiemVault** — an ERC-4626 vault deployed on Base mainnet.
ERC-4626 is the DeFi standard for yield-bearing token vaults: deposit an asset,
receive shares; shares appreciate as the vault earns yield.

**DiemVault** implements ERC-4626 with one modification: _async redemptions_.
Because DIEM has a 24-hour Venice cooldown when unstaking, redemptions are batched
and processed in a 2-step cycle (request → claim). See the [Redemption lifecycle](./redemption-lifecycle.md) page.

## The keeper

An off-chain keeper script (`scripts/harvest.ts`) monitors the vault's USDC balance.
When USDC accumulates (from inference sales), the keeper calls `harvest()`:

1. Vault swaps accumulated USDC → DIEM on Aerodrome SlipStream (concentrated liquidity)
2. Vault stakes the new DIEM on Venice
3. Total assets increase → `vDIEM:DIEM` rate rises → all depositors benefit

The keeper is being migrated to a MetaMask Smart Account with ERC-7715 permissions,
eliminating the need for a trusted EOA.

## The pricer

An off-chain pricer (`scripts/pricer.ts`) runs every hour. For each Venice model:

1. Fetches the Surplus (and carpe-diem) offer book
2. Computes a target price = P25 of healthy competitors × (1 - undercut fraction)
3. Applies a hard floor at 25% of Venice's direct price (anti-sybil defense)
4. PATCHes the offer price if the change exceeds a 2% churn threshold

The pricer is a _router_: it runs independently on each marketplace channel, so the
vault is always competitive wherever buyers are looking.

## Revenue sources

| Source | Token | Frequency |
|---|---|---|
| Surplus Intelligence | USDC | Per-inference settlement |
| carpe-diem.xyz | DIEM directly | Per-inference settlement |

USDC earnings are harvested into DIEM via Aerodrome. DIEM from carpe-diem arrives
directly in the vault — no swap step needed.

## The treasury

A fraction of each harvest (default: 0%) flows to the **Treasury** contract.
The treasury is a permanent DIEM sink for Protocol-Owned Inference bootstrapping.
The fraction is owner-settable (via the Safe multisig) up to 10%.
