---
sidebar_position: 4
title: Risk disclosure
---

# Risk disclosure

**cache. is experimental software. Do not deposit funds you cannot afford to lose.**

---

## Smart contract risk

DiemVault has not been formally audited. The code is open-source and has been
reviewed internally, but an independent audit has not yet been conducted.

Smart contract bugs could lead to loss of funds. Mitigations in place:
- Conservative `depositCap` limits total exposure
- No upgradeable proxies — the contract is immutable
- Fork tests against mainnet state cover the key paths
- A Sherlock audit contest is planned at $50k+ TVL

## Protocol risk

The vault depends on Venice (DIEM staking), Surplus Intelligence (offer marketplace),
and Aerodrome (liquidity). If any of these protocols experience downtime, exploits,
or parameter changes, vault earnings could be reduced or halted.

## Redemption latency

Redemptions are batched with a ~24h Venice cooldown. Worst-case wait from
`requestRedeem` to `claimRedeem` is ~48 hours. Your DIEM is safe but illiquid
during this window.

## Yield variability

Inference demand fluctuates. When demand is low, USDC earnings decrease and the
vault's `vDIEM:DIEM` rate rises more slowly. Yield is not guaranteed.

## Pricer / keeper risk

The keeper and pricer are off-chain scripts. If they fail (Railway outage, API
key expiry, RPC issues), harvests and price updates may be delayed. Deposits and
redemptions remain possible — only yield accrual is paused.

## No pause function

The vault has no `pause()` function by design (operators have soft-pause options:
`setDepositCap(0)` and `setKeeper(0x0)`). In an emergency, pausing new deposits
is possible but in-progress redemptions cannot be halted.

---

_This disclosure does not constitute financial advice._
