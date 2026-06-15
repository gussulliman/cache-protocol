# antseed.com Integration Spec

> ## ✅ VERIFIED AGAINST PUBLIC DOCS — 2026-06-06
>
> Verified read-only against `antseed.com`, `antseed.com/docs/lightpaper`,
> `antseed.com/docs/faq`, `antseed.com/ants-token`, and `github.com/AntSeed/antseed`
> on **2026-06-06**. No auth, sign-up, or write requests were made. `diem.antseed.com`
> is a client-rendered SPA that did not return readable content, and
> `diem.antseed.com/docs` returns 404 — see **Open gaps**.
>
> **Headline finding (read this first):** our STRATEGY described AntSeed as an
> "open-source **DIEM vault**." **That is wrong.** AntSeed is an open, GPL-3.0,
> peer-to-peer **inference marketplace** — providers sell AI inference and settle in
> **USDC on Base** via payment-channel contracts. **It has a real, ungated seller
> surface that cache could sell Venice inference through**, exactly the kind of
> "sell *through* a neutral marketplace" relationship STRATEGY §11 permits. This
> reverses the §11 rationale for dropping AntSeed (which assumed it was a vault).
> → **FLAGGED as a Tier 2 reconsideration** (see STRATEGY §4).
>
> A *separate* product, `diem.antseed.com` ("DIEM Provider Capacity Program"), does
> exist and carries a 10% operator fee, but its mechanics are **not publicly
> documented** — whether it is a third-party DIEM deposit vault or a managed
> capacity program is unconfirmed (**GAP-NEEDS-HUMAN-OUTREACH**).

---

## Overview

| Property | Value |
|---|---|
| What it is | Peer-to-peer AI **inference marketplace** (not a vault) |
| Repo | `github.com/AntSeed/antseed` — **GPL-3.0**, open source |
| Settlement token | **USDC on Base** (also "Base/Arbitrum" per README) — NOT DIEM, NOT $ANTS |
| Discovery | BitTorrent DHT (decentralised; no central listing/approval) |
| Transport | Encrypted P2P (WebRTC) buyer↔provider |
| Seller gate | **None** — "anyone can provide, no approval needed"; no KYC, no staking |
| Token | `$ANTS` — ongoing emissions (not a one-time airdrop), see below |
| Distinct sub-product | `diem.antseed.com` "DIEM Provider Capacity Program" (mechanics undocumented) |

AntSeed is structurally closer to **Surplus** than to carpe-diem: a neutral marketplace
where cache would be a **provider/seller** settling in **USDC** (then `harvest()` swaps
USDC→DIEM, the same flow we already run for Surplus). It is NOT a venue where we deposit
DIEM.

---

## Is there a sellable marketplace surface? — YES (this is the key answer)

Selling inference through AntSeed as a provider is open and permissionless:

1. Run the AntSeed node (`antseed seller setup` → writes `~/.antseed/config.json`;
   `antseed seller start`). Config holds `providers, services, pricing, categories,
   ports, baseUrl`; secrets (e.g. the Venice API key for an **API-proxy provider**) go in
   env vars.
2. Provider types anyone can offer: **raw inference** (any model/GPU/fine-tune **or API
   proxy** — a Venice proxy qualifies), **routing services**, **AI-agent wrappers**.
3. Announce capacity on the BitTorrent DHT; buyers discover and connect over P2P.
4. **Settlement (USDC, Base) via cumulative payment channels:**
   - `AntseedDeposits` — holds buyer funds.
   - `AntseedChannels` — manages session lifecycle, holds no funds; tracks per-agent
     reputation counters (channel count, ghost count, volume, last settlement).
   - Buyers sign **off-chain EIP-712 `SpendingAuth` vouchers**; the **seller** submits
     on-chain actions (reserve → settle → `close()`). Buyers never transact on-chain
     beyond the initial USDC deposit.

> Implication for cache: this is a **§11-compatible sell-through channel**, parallel to
> Surplus. Revenue arrives as **USDC** (not DIEM), so it would route through the existing
> `harvest()` USDC→DIEM swap — unlike carpe-diem, no payout-recipient redesign is needed.

### Contract addresses

- `AntseedDeposits` / `AntseedChannels` — **addresses NOT published** in the lightpaper,
  FAQ, or README (Solidity is ~11% of the repo). GAP — read from the deployed repo/chain
  before any integration.
- `$ANTS` token — `0xa87EE81b2C0Bc659307ca2D9ffdC38514DD85263` (Base, ERC-20).

---

## Is there a DIEM vault? — A "DIEM Provider Capacity Program" exists, mechanics unconfirmed

`diem.antseed.com` is titled **"DIEM Provider Capacity Program."** The only documented
fact is a fee: *"Any DIEM program/operator fee is governed by the separate DIEM Provider
Capacity Program rules"* and the `/ants-token` page notes **a 10% program/operator fee**.

What is **NOT** publicly documented (the page is an unrendered SPA; `/docs` 404s):

- Whether it accepts **third-party DIEM depositors** at all.
- Economic model — **Mac/managed-capacity** (operator runs capacity for a 10% fee),
  **Yearn** (pooled + compounding), or **closed protocol treasury**. The "Provider
  Capacity Program" framing *suggests* a managed-capacity program (providers contribute
  DIEM-funded Venice capacity, AntSeed operates it, 10% fee) rather than a pooled deposit
  vault — but this is **inferred, not confirmed**.
- Any contract addresses or deposit mechanics.

→ **GAP-NEEDS-HUMAN-OUTREACH.** Do not act on the DIEM program until a human gets the
real terms. Regardless of its shape, STRATEGY §11 says cache does **not deposit** DIEM
into another protocol's vault — so this program is only interesting if it turns out to be
a *sell-through* surface, which is not what its name implies.

---

## Aggregator / buyer-side endpoints

- **Buyer API:** the local node exposes `http://localhost:8377/v1` (OpenAI- and
  Anthropic-compatible), routing requests across the provider market. There is no hosted
  public buyer API — it runs on the buyer's own node.
- **Router/aggregator:** a *provider type* anyone can offer ("latency-optimized,
  cost-minimizing, TEE-only, jurisdiction-aware"); routers earn per-routed-request and
  consume on-chain reputation. No router registration/fee structure is published.

---

## $ANTS token & emissions (NOT a one-time airdrop)

- **Token:** `0xa87EE81b2C0Bc659307ca2D9ffdC38514DD85263` (Base, ERC-20). Hard cap
  **1,040,000,000 ANTS**; **current supply 0** (emissions "begin when the contract is
  deployed on Base" — not yet emitting at verification time).
- **Not an airdrop — ongoing emissions.** No snapshot, no one-time event.
- **Allocation:** Provider Pool **50%**, Buyers **20%**, Ecosystem Reserve **15%**,
  Contributors **15%**.
- **Schedule:** epoch = 1 week; first budget **5M ANTS**; halving every 104 epochs
  (~2 years); six halvings total.
- **Seller (provider) eligibility:** "serve real requests and settle on-chain"; capped at
  50% of the seller bucket per seller per epoch. **Currently LOCKED** — *"Seller ANTS
  emissions are currently tracked but routed into a dedicated Provider Pool and locked
  for now."* Future claimability depends on validation/audits/proof systems and **may
  involve slashing.**
- **Buyer eligibility:** deposit USDC, use the network, pay for services; capped 5% of the
  buyer bucket per buyer per epoch; subject to anti-abuse filters.
- **Legal:** "ANTS does not represent equity, ownership, debt, profit share, revenue
  share, claim on assets, or any right to receive payments." Transfers **currently
  restricted**.

> So the earlier STRATEGY note "AntSeed has an active airdrop with real $-value" is
> **overstated**: emissions haven't started (supply 0), the **provider pool is locked**
> with no unlock date, transfers are restricted, and rewards may be slashable. Real value
> to a seller today ≈ a tracked, locked, non-transferable claim of uncertain worth.

---

## Open gaps (require human verification / outreach)

1. **DIEM Provider Capacity Program mechanics** (`diem.antseed.com`) — vault vs managed
   program, third-party deposit acceptance, the 10% fee terms, contracts.
   **GAP-NEEDS-HUMAN-OUTREACH.**
2. **`AntseedDeposits` / `AntseedChannels` addresses** — not published in docs; read from
   the deployed repo/chain before integrating the seller flow.
3. **Provider onboarding specifics** — exact `~/.antseed/config.json` schema for an
   API-proxy (Venice) provider, pricing format, and the `reserve/settle/close` call ABIs.
4. **$ANTS provider-emission unlock** — no timeline; slashing rules undefined.

None of these were fabricated to fill the spec — each is flagged as unknown.

---

## Outreach answers from public sources (2026-06-06)

> A second, deeper pass read the **GPL-3.0 source** directly
> (`github.com/AntSeed/antseed` — `packages/contracts/*.sol`,
> `packages/node/src/payments/evm/*`) plus the public docs, **read-only, no
> accounts/writes/auth**. This answers the outreach questions *from code*, so several
> items the first pass left as gaps are now resolved — and two earlier claims are
> **corrected**. Confidence labels: **VERIFIED** (read from source), **INFERRED**,
> **NOT FOUND**. These findings are reflected in `scripts/lib/antseed.ts`.

### (a) Can a contract be the AntSeed seller and route USDC payouts to cache.? — **Yes, via `AntseedSellerDelegation` inheritance (VERIFIED, CORRECTED 2026-06-06)**

> **CORRECTION.** An earlier pass concluded "No — a contract-wallet seller cannot
> receive USDC payouts" and recommended a hot-wallet **seller-EOA + sweep + cap**
> workaround. **That was based on a misread.** A re-read of `AntseedChannels.sol`
> on 2026-06-06 confirmed **no seller signature is ever verified** — only the
> **buyer's** EIP-712 signature (`_verifyReserveAuth` / `_verifySpendingAuth`
> check against `channel.buyer`). The seller is simply `msg.sender` of
> `reserve()` / `settle()` / `close()`, so **any contract can be the seller by
> being `msg.sender`.** No ERC-1271, no `SignatureChecker`, no fork required.

The supported, canonical way to make a **contract** the seller is the façade
base AntSeed ships for exactly this: **`AntseedSellerDelegation`**. The deployed
contract is recorded as `channel.seller`; authorized EOAs drive the lifecycle via
`isOperator` (a tx-signer role, not custody); USDC settlements land in the
contract. `DiemStakingProxy` is the upstream reference implementation of the same
base.

**cache. implementation:** `CacheSellerDelegation` inherits
`AntseedSellerDelegation` and overrides `settle`/`topUp`/`close` to forward the
net USDC payout **atomically to the immutable vault address** in the same
transaction (operator fee hard-zeroed). The vault is the recipient; there is no
hot-wallet float and no sweep. See `contracts/src/CacheSellerDelegation.sol` and
the **AS-DELEGATION-1** spec (`agent/cache-seller-delegation-spec.md`).

> The original "seller-EOA + sweep + cap" recommendation is **shelved** (kept in
> STRATEGY §11 as a historical note), and the upstream ERC-1271 PR draft is
> marked **OBSOLETE** (`outreach/ANTSEED_ERC1271_PR.md`).

### (b) Onboarding / KYC gates — permissionless, but not zero-gate (VERIFIED)

No KYC, no allowlist (FAQ + become-a-provider guide; nothing in code). **But two
on-chain prerequisites exist** (this **corrects** the earlier "no KYC, no staking"):

1. **ERC-8004 identity** — the seller must own an `agentId`; `AntseedStaking._stakeFor`
   reverts `NotAgentOwner` unless the registry's `ownerOf(agentId) == seller`. Registry
   at `0x8004A169FB4a3325136EB29fA0ceB6D2e539a432`. CLI: `antseed seller register`.
2. **USDC stake ≥ `MIN_SELLER_STAKE = 10_000_000` (10 USDC)** — `reserve()` reverts
   `SellerNotStaked` unless `isStakedAboveMin(msg.sender)`. Stake is owner-bound and
   **slashable** on unstake via an optional `AntseedSlashing`.

### (c) Seller fees beyond the 10% DIEM program fee — the marketplace is NOT free (VERIFIED)

There is a **protocol platform fee on every settlement**: `platformFee = delta *
PLATFORM_FEE_BPS / 10000`, with **default `PLATFORM_FEE_BPS = 200` (2%)** (asserted in
tests), capped at `MAX_PLATFORM_FEE_BPS = 1000` (10%), owner-settable, and **forced to
0 if `protocolReserve == address(0)`**. The seller receives `delta − platformFee`; the
fee goes to `registry.protocolReserve()`.

- A **direct seller pays only this 2%.** The **10% DIEM fee** is the operator cut taken
  by the `DiemStakingProxy` facade and applies **only** if you sell *through* the DIEM
  program (which cache does not — that's the vault, §11).
- **Doc/code discrepancy to flag:** the FAQ says "Network fees are set to 4%", but the
  on-chain default is **2%**. Trust the chain; the figure is owner-mutable up to 10%.

### (d) Events & ABI to monitor our sold volume (VERIFIED)

From `AntseedChannels.sol` / SDK `channels-client.ts`. Encoded in
`antseedChannelsAbi` / `antseedDepositsAbi` in `antseed.ts`; `getSettledVolumeUsdc()`
reads our settled USDC by filtering `ChannelSettled` on `seller == us`.

- `ChannelSettled(bytes32 indexed channelId, address indexed buyer, address indexed seller, uint128 cumulativeAmount, uint128 delta, uint128 totalSettled, uint256 platformFee, bytes metadata)` ← per-settlement volume (`delta` = USDC this round; `platformFee` = cut).
- `Reserved(bytes32 indexed channelId, address indexed buyer, address indexed seller, uint128 maxAmount)`
- `ChannelClosed(bytes32 indexed channelId, address indexed buyer, address indexed seller, uint128 settledAmount, uint128 refund)`
- `ChannelTopUp(...)`, `CloseRequested(...)`, `ChannelWithdrawn(...)`
- `AntseedDeposits`: `Deposited(address indexed buyer, uint256 amount)`, `WithdrawalExecuted(...)`, `OperatorSet(...)`.
- Seller-called fns: `reserve(address buyer, bytes32 salt, uint128 maxAmount, uint256 deadline, bytes buyerSig)`, `settle(bytes32 channelId, uint128 cumulativeAmount, bytes metadata, bytes buyerSig)`, `close(bytes32 channelId, uint128 finalAmount, bytes metadata, bytes buyerSig)`, `topUp(...)`.
- **When monitoring a facade (DIEM) seller**, filter `ChannelSettled.seller == <facadeAddress>`, not the EOA.

**Contract addresses ARE published** (this **corrects** the earlier "addresses NOT
published" gap), from `packages/node/src/payments/evm/chain-config.ts` (Base mainnet,
chainId 8453). Encoded in `ANTSEED_CONTRACTS`:

| Contract | Address |
|---|---|
| AntseedDeposits | `0x0F7a3a8f4Da01637d1202bb5443fcF7F88F99fD2` |
| AntseedChannels | `0xBA66d3b4fbCf472F6F11D6F9F96aaCE96516F09d` |
| AntseedStaking | `0x3652E6B22919bd322A25723B94BB207602E5c8e6` |
| ERC-8004 IdentityRegistry | `0x8004A169FB4a3325136EB29fA0ceB6D2e539a432` |
| AntseedStats | `0x15649ff076bfa5e37e24ee3154a00503149954fd` |
| USDC (Base) | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` |
| $ANTS | `0xa87EE81b2C0Bc659307ca2D9ffdC38514DD85263` |

Channels/Stats deploy block (event-scan floor): **44469557**. Network-stats indexer:
`https://network.antseed.com`. *Caveat:* these are the **repo's declared defaults**; no
authenticated BaseScan read independently confirmed they are live/verified on-chain.

### (e) EIP-712 SpendingAuth voucher (VERIFIED)

Domain (`EIP712("AntseedChannels","1")`, `verifyingContract` = the AntseedChannels
address, **not** any facade): `{name:"AntseedChannels", version:"1", chainId:8453,
verifyingContract:0xBA66…F09d}`. Encoded in `ANTSEED_EIP712`.

- `SpendingAuth(bytes32 channelId,uint256 cumulativeAmount,bytes32 metadataHash)` —
  `metadataHash = keccak256(abi.encode(version=1, cumInputTokens, cumOutputTokens, cumRequestCount))`.
- `ReserveAuth(bytes32 channelId,uint128 maxAmount,uint256 deadline)`.
- Also `SetOperator(address operator,uint256 nonce)` on the **AntseedDeposits** domain.
- **The buyer signs** (off-chain, EOA/ecrecover); **the seller submits** on-chain. cache,
  as a seller, never *mints* a SpendingAuth — it only receives and submits them.

### (f) diem.antseed.com "DIEM Provider Capacity Program" mechanics — INFERRED from code; docs NOT FOUND

The program is the on-chain **`DiemStakingProxy`** (a seller **facade**, `is
AntseedSellerDelegation, IERC1271, Pausable`). Users `stake()` a **DIEM ERC-20**, which
the proxy forward-stakes into an external `IDiemStake` venue (with cooldown + batched
unstaking); USDC from AntSeed channel settlements is distributed **pro-rata to DIEM
stakers** (`claimUsdc`), and ANTS emissions per epoch (`claimAnts`). So it is a
**managed/pooled capacity + reward-distribution vault** — confirming STRATEGY's "Product 2
is a vault, don't deposit."

- **The 10% fee** = `DEFAULT_OPERATOR_FEE_BPS = 1000`, taken by `_takeOperatorFee` on
  every settle/close/topUp net payout (and on claimed ANTS) before distribution, paid to
  `operatorFeeRecipient`; owner-settable up to `MAX_OPERATOR_FEE_BPS = 2000` (20%). **It
  stacks on top of the 2% protocol fee from (c).**
- **Public prose: NOT FOUND.** `diem.antseed.com` is a client-rendered SPA (only the
  `<title>` "DIEM Provider Capacity Program | AntSeed" is retrievable); `/docs` 404s;
  the FAQ has one line ("governed by the separate DIEM Provider Capacity Program rules").
  No third-party writeup was reachable (WebSearch unavailable in that pass). **No
  `DiemStakingProxy` deployed address is published** (deployed per-operator, discovered
  at runtime) — **NOT FOUND**.

### (g) How does a seller publish peer metadata containing `sellerContract`? — **Full libp2p node required (VERIFIED, Stu 2026-06-06)**

Researched out-of-band by Stu via on-chain reads + source-read of all 14
files in `github.com/AntSeed/antseed/packages/node/src/discovery/`.

**Bottom line:** there is **no lighter path** than running a `packages/node`
libp2p instance. Specifically:

- Discovery is **DHT-only with interval re-announce** (`announcer.ts` →
  `setInterval(reannounceIntervalMs)`).
- No sign-and-POST / HTTP registry / file-push publish surface exists.
- The `sellerContract` field rides in a v8 signed metadata blob served via
  trivial `GET /metadata` — but that serve path runs on the same node and does
  NOT replace DHT presence.
- Required: `SellerContractConfig { sellerContract }` in the announcer config,
  plus the node identity wallet must be registered as `isOperator(true)` on
  the delegation contract. `seller-address-resolver.ts` throws
  `SellerAuthorizationError` for buyers if `isOperator(peerAddress)` is false.

**Operational implication:** AntSeed integration requires running a live
24/7 node. cache. v0 hosts on Railway alongside the existing cache. service
(see LAUNCH_RUNBOOK Part 13 Step 6 for the bring-up sequence).

**Corroboration on Venice contract-wallet daily allowance (Stu, same run):**
DiemStakingProxy `0x1f22...18C9` shows **98 channel settlements + 98
`UsdcDistributed` events in the last 26h** (most recent inflow at
2026-06-06 17:26:25 UTC), ~10% operator fee retained, live 30+ days.
This proves Venice's contract-wallet allowance accrual works for at least
one address. Our vault's identical-pattern address shows $0 / 0 spendable
despite continuous stake — so the diagnosis sharpens to "Venice has the
fix but our vault address isn't covered." Erik V bump in flight.

**DiemStakingProxy's 10% operator fee** routes to a separate contract at
`0x0f7a..9fd2` — almost certainly the entity that runs their inference
node + Venice traffic. cache. v0 sets `operatorFeeBps = 0` because cache.
operates the node directly; if we later outsource the node to a third party,
that fee is the lever for compensating them.

### Net corrections to this spec from the source read

1. **Addresses ARE published** (core protocol) — see (d). (Earlier: "NOT published.")
2. **Seller gate is not zero** — ERC-8004 identity + ≥10 USDC slashable stake — see (b).
   (Earlier overview said "no KYC, no staking"; KYC still none, staking now confirmed.)
3. **Marketplace is not free for sellers** — a 2% protocol fee always applies (if a
   protocol reserve is set) — see (c).
4. **A controlled façade contract CAN be the seller and route USDC to the vault** —
   payouts go to `msg.sender` of the lifecycle calls, and no seller signature is
   checked, so cache. inherits `AntseedSellerDelegation` (as
   `CacheSellerDelegation`) and forwards USDC atomically to the immutable vault —
   no hot-wallet seller-EOA or sweep needed. **This corrects an earlier pass that
   said a contract seller was impossible** — see (a).

> The overview table near the top still reads "Seller gate: None … no KYC, no staking"
> and "addresses NOT published" — both are **superseded by this section** (kept above for
> the audit trail of how the understanding evolved). antseed.ts encodes the corrected
> facts.

---

## Relationship to cache (summary for STRATEGY)

| Question | Verified answer |
|---|---|
| Is AntSeed a DIEM vault? | **No** — it's a P2P inference marketplace (GPL-3.0). A separate `diem.antseed.com` "Capacity Program" exists but its mechanics are undocumented. |
| Sellable surface we could sell *through*? | **Yes** — open provider role, USDC-on-Base settlement. §11-compatible. **Flagged as a Tier 2 reconsideration.** |
| Should cache *deposit* DIEM into AntSeed? | **No** (§11 unchanged) — but the original "it's a vault, so depositing violates §11" reasoning was factually wrong; the correct reason to not deposit is the general §11 principle, not AntSeed's nature. |
| Airdrop worth chasing? | Marginal today — emissions not live (supply 0), provider pool locked, transfers restricted, slashable. |
