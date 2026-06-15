---
sidebar_position: 5
title: Architecture
---

# Architecture

cache. is a single-chain ERC-4626 vault on Base that automates the yield loop between Venice AI inference staking and Surplus/carpe-diem offer markets.

## Component map

```
┌─────────────────────────────────────────────────────────────────┐
│                          USER LAYER                             │
│   deposit DIEM → vDIEM shares   |   requestRedeem → claimRedeem │
└───────────────────────┬─────────────────────────────────────────┘
                        │ ERC-4626
┌───────────────────────▼─────────────────────────────────────────┐
│                      DiemVault.sol                              │
│  • totalAssets = totalStaked − pendingBatch                     │
│  • Async redemption: batch → flush → cooldown → unstake → claim │
│  • Harvest: USDC → Aerodrome SlipStream swap → stake DIEM       │
│  • _decimalsOffset = 6  (24-decimal vDIEM, anti-inflation)      │
└───────┬──────────────────────┬──────────────────────────────────┘
        │                      │
   Venice stake           Aerodrome swap
        │                      │
┌───────▼──────┐     ┌─────────▼────────┐
│  IDiem.sol   │     │ SlipStream pool   │
│  (Venice AI) │     │ USDC/DIEM LP      │
└──────────────┘     └──────────────────┘

KEEPER LAYER
┌───────────────────────────────────────────────────────────────┐
│  ERC-4337 Smart Account  (1Shot relayer, ERC-7715 scoped)     │
│  Permission: harvest() only, 144 calls/day, 365d validity     │
│  Scripts: relay-harvest.ts, rotate-keeper.ts                  │
└───────────────────────────────────────────────────────────────┘

PRICING LAYER
┌────────────────────────────────────────────────────────────────┐
│  pricer.ts  (Railway cron)                                     │
│  ┌─────────────────┐   ┌──────────────────────────────────┐   │
│  │ Surplus channel │   │ carpe-diem channel               │   │
│  │ P25 antiSybil   │   │ SIWE auth, DIEM collateral stake │   │
│  └─────────────────┘   └──────────────────────────────────┘   │
│  Shared core: pricer-core.ts (pure, fully tested)             │
└────────────────────────────────────────────────────────────────┘

MONITORING LAYER
┌────────────────────────────────────────────────────────────────┐
│  harvest.ts → Discord webhook on Harvested                     │
│  monitor-batches.ts → stuck-batch alert (>2h overdue)         │
│  monitor-settlements.ts → settlement failure rate alert       │
│  observability.ts → Datadog HTTP API (gauge, log, report)     │
└────────────────────────────────────────────────────────────────┘

PERIPHERAL CONTRACTS
┌────────────────────────────────────────────────────────────────┐
│  Treasury.sol    — receives DIEM from vault, no withdraw       │
│  LvDIEMWrapper.sol — liquid ERC-20 wrapping of vDIEM shares   │
│  DiemVaultOracle.sol — Chainlink AggregatorV3 adapter         │
└────────────────────────────────────────────────────────────────┘
```

## Key design decisions

**Why async redemption?** Venice DIEM has a 24h cooldown per holder. The vault batches requests into windows and initiates a single `initiateUnstake` call per window to work around the one-cooldown-per-holder constraint.

**Why `_decimalsOffset = 6`?** Defending against the ERC-4626 inflation (donation) attack. This gives vDIEM 24 decimal places. The ratio math cancels cleanly so the user-visible rate remains 1.0 at vault launch.

**Why P25 anti-sybil pricing?** Surplus Intelligence's offer ranking rewards the cheapest price that is also a real node (backed by stake). P25 filters out ghost offers and anchors to the 25th-percentile real price.

**Why separate Surplus + carpe-diem channels?** Different buyer audiences, different collateral mechanics. The same pricer-core.ts logic runs against both channels via thin adapters, keeping the business logic in one place.
