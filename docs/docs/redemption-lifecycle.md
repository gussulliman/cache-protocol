---
sidebar_position: 7
title: Redemption lifecycle
---

# Redemption lifecycle

DIEM allows only one cooldown per holder at a time. The vault works around this
by batching redemption requests into 24-hour windows.

## Flow

```
User calls requestRedeem(shares)
  └── shares burned, request recorded in the current batch
  
Anyone calls flush()  (permissionless)
  └── requires: ≥24h since this batch opened
  └── DIEM enters Venice's 24h cooldown
  └── new batch opens for incoming requests
  
Anyone calls unstakeBatch(batchId)  (permissionless)
  └── requires: Venice cooldown elapsed (~24h after flush)
  └── DIEM returns to vault

User calls claimRedeem(batchId)
  └── DIEM transferred to user
```

## Timing

| Step | Wait time |
|---|---|
| requestRedeem → flush | 0–24h (depends on when in the batch window) |
| flush → unstakeBatch | ~24h (Venice cooldown) |
| unstakeBatch → claimRedeem | Immediate |
| **Total worst-case** | **~48h** |
| **Total average** | **~36h** |

## Notes

- `flush()` reverts if the previous batch hasn't completed unstaking yet
  (one-cooldown-per-holder constraint)
- Both `flush()` and `unstakeBatch()` are permissionless — the monitor bot
  calls them automatically (`scripts/monitor-batches.ts`)
- `claimRedeem()` is internally permissioned: only the original requester
  can claim their DIEM (checked via `msg.sender`)
