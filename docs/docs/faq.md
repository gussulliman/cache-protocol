---
sidebar_position: 3
title: FAQ
---

# Frequently asked questions

**What is vDIEM?**  
vDIEM is the ERC-4626 vault share token you receive when you deposit DIEM into cache.
One vDIEM represents your proportional claim on the vault's DIEM holdings. As the
vault earns yield, the `vDIEM:DIEM` conversion rate rises — your vDIEM redeems for
more DIEM over time.

**How long does redemption take?**  
Worst-case ~48 hours; average ~36 hours. Venice has a 24-hour DIEM cooldown, so the
vault batches redemptions in 24h windows. After requesting, wait for the current
batch to flush and complete the cooldown, then claim.

**Is there a fee?**  
No protocol fee currently. The vault's revenue (inference earnings) flows entirely
to depositors. A treasury split (default 0%) can be enabled by the Safe multisig.

**Is there a minimum deposit?**  
No. Any amount of DIEM can be deposited.

**Is the code audited?**  
Not yet. An audit is planned at $50k+ TVL. The code is open-source.

**What happens if Venice goes down?**  
DIEM staked in Venice stays safe. The vault cannot earn inference revenue during
downtime, but existing deposits are not at risk. Once Venice is back, the keeper
resumes harvesting.

**Why does vDIEM have 24 decimals?**  
DiemVault uses OpenZeppelin's ERC-4626 with `_decimalsOffset = 6` to defend against
the ERC-4626 inflation (donation) attack. This means vDIEM has 18 + 6 = 24 decimal
places. The `vDIEM:DIEM` ratio at an empty vault is exactly 1.0 (not 1,000,000)
because the decimal offset cancels out in the conversion math.
