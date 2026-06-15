---
sidebar_position: 6
title: Contracts
---

# Contracts

All contracts are deployed on **Base mainnet**. Source code is in `contracts/src/`.

## DiemVault

The core ERC-4626 vault. Accepts DIEM deposits, stakes them in Venice, harvests USDC inference revenue by swapping back to DIEM via Aerodrome SlipStream, and manages async batch redemptions.

| Method | Access | Description |
|---|---|---|
| `deposit(assets, receiver)` | Public | Deposit DIEM, receive vDIEM shares |
| `requestRedeem(shares)` | Public | Burn shares, queue DIEM redemption |
| `flush()` | Permissionless | Initiate Venice cooldown for current batch |
| `unstakeBatch(batchId)` | Permissionless | Complete unstake after cooldown elapses |
| `claimRedeem(batchId)` | Redeemer only | Transfer DIEM to caller |
| `harvest(amountIn)` | Keeper / Owner | Swap vault USDC → DIEM and stake |
| `setKeeper(addr)` | Owner | Rotate the keeper EOA / smart account |
| `setDepositCap(cap)` | Owner | Soft-cap on total DIEM controlled |

Key state variables:
- `totalStaked` — DIEM currently in Venice stake
- `cooldownAmount` — DIEM in cooldown (flushed, not yet unstakeable)
- `drainedClaimable` — DIEM unstaked, awaiting `claimRedeem`
- `pendingRedeemAssets` — DIEM earmarked but not yet unstaked
- `depositCap` — 0 = unlimited

## Treasury

Receives a fraction of harvested DIEM from the vault (if `treasuryFraction > 0` is set). One-way: DIEM only moves in, there is no withdrawal function.

| Method | Access | Description |
|---|---|---|
| `acceptDeposit(amount)` | Vault only | Record incoming DIEM |
| `totalDiemBalance()` | View | Current DIEM held |

## LvDIEMWrapper

Liquid ERC-20 wrapper for vDIEM shares. Adds two redemption paths over the async vault: instant (from working-capital pool) and queued (delegates to vault's batch system).

| Method | Access | Description |
|---|---|---|
| `mint(vdiemAmount)` | Public | Wrap vDIEM 1:1 for lvDIEM |
| `burnInstant(amount)` | Public | Unwrap immediately from pool |
| `burnQueued(amount)` | Public | Unwrap via vault async redemption |
| `claimPending(claimId)` | Permissionless | Forward vault claim to beneficiary |

## DiemVaultOracle

Chainlink `AggregatorV3Interface` adapter. Exposes the current `vDIEM/DIEM` rate so lending protocols can use vDIEM as collateral.

- `decimals()` → 18
- `description()` → `"vDIEM/DIEM"`
- `latestRoundData()` → reads `vault.convertToAssets(1e24)`

## Interfaces

- `IDiem` — Venice DIEM staking interface (`stake`, `initiateUnstake`, `unstake`, `cooldownDuration`)
- `ISlipStreamRouter` — Aerodrome SlipStream swap interface
- `ISlipStreamQuoter` — Aerodrome SlipStream quote interface
