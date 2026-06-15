# cache. HYBRID proxy

Backend service for the HYBRID model: **depositors get free self-consumption of
Venice AI inference up to their proportional share of the vault's daily
allowance**, alongside yield from marketplace-sold residual capacity.

> Status: **v0, local-only.** Does not open public endpoints, does not push
> on-chain, does not pin to a real IPFS service. See *Hard constraints* below.

---

## Architecture

### Request flow

```
depositor wallet ──SIWE sign once──▶ POST /v1/setup ──▶ cache_sk_… API key
                                                            │
        (thereafter: plain bearer token, identical to using Venice directly)
                                                            ▼
   client ──Bearer cache_sk_…──▶ POST /v1/chat/completions ──▶ Venice upstream
                                       │
                                       ├─ resolve key → depositor
                                       ├─ quota = vDIEM share × vault allowance
                                       ├─ pre-flight cost estimate
                                       ├─ 402 if consumed + estimate > quota
                                       ├─ forward (or offline stub)
                                       └─ record actual cost + audit row
```

**UX requirement:** identical to using Venice directly. The depositor signs
*once* at setup; every subsequent request is a normal bearer-token call — no
per-request signing.

### Quota math (`lib/quota.ts`)

```
share(d)  = vDIEM_balance(d, epochSnapshot) / total_vDIEM_supply(epochSnapshot)
quotaUsd  = share(d) × vault_daily_allowance_usd
```

Invariants:
1. `epochSnapshot` = the Base block at midnight UTC of the epoch; fixed for the
   whole day, so shares can't be gamed by intraday transfers.
2. The sum of all depositors' quotas equals the vault allowance — no
   double-counting.
3. `consumed_today < quota` is enforced on every request.

USD is stored as integer **micro-USD** (1e-6 USD) everywhere on the wire and in
sqlite, so accounting is exact.

### Trust model & attestation cadence

- **Open source proxy** — anyone can audit the metering logic.
- **Weekly Merkle root on-chain** — each leaf commits to one depositor's weekly
  usage: `keccak256(abi.encode(depositor, week_id, total_consumed_usd_micro, request_count))`,
  combined with OpenZeppelin sorted-pair hashing so inclusion proofs verify
  on-chain (Sprint 6: `CacheUsageLogger`).
- **Full ledger pinned to IPFS** — anyone can re-derive the root and check it
  against the on-chain value.

Because each depositor's quota is `vDIEM share × allowance` and vDIEM balances
are public on Base, the backend **cannot** bill a depositor beyond their
mathematically-bounded quota without the fraud being publicly detectable.

---

## Layout

```
src/
  server.ts              # Hono app + @hono/node-server entrypoint
  routes/
    setup.ts             # GET /v1/setup/nonce, POST /v1/setup, POST /v1/revoke
    completions.ts       # POST /v1/chat/completions (Venice mirror + quota)
    account.ts           # GET /v1/account (dashboard state)
  lib/
    env.ts               # config loader (dotenv + defaults)
    auth.ts              # SIWE verification + single-use nonce store
    crypto.ts            # cache_sk_ key generation + sha256 hashing
    ledger.ts            # sqlite: api_keys, daily_usage, request_log, weekly_roots
    vault.ts             # viem on-chain reads (vDIEM balance/supply, epoch block)
    venice.ts            # Venice forwarder + offline stub + cost model
    quota.ts             # quota math + epoch/week + USD↔micro helpers
    merkle.ts            # weekly attestation tree (sorted-pair) + IPFS publish
    context.ts           # dependency wiring (config/ledger/vault/nonces)
  bin/
    merkle-publish.ts    # build + persist a week's attestation (local, offline)
  test/                  # node:test suites (quota, ledger, auth, merkle)
```

---

## Local dev

```bash
cd proxy
npm install
cp .env.example .env       # leave VENICE_API_KEY blank to use the offline stub
npm run dev                # tsx watch src/server.ts
```

With `VENICE_API_KEY` blank the proxy uses a deterministic **offline stub
upstream** and never makes a real Venice call — this is the dev/CI default.

```bash
npm run typecheck          # tsc --noEmit
npm test                   # node:test suites (50+ tests)
npm run merkle-publish      # build last week's attestation into out/weekly-<id>.json
```

### API reference (mirrors Venice)

| Method | Path                     | Auth          | Purpose |
|--------|--------------------------|---------------|---------|
| GET    | `/v1/setup/nonce`        | none          | issue a single-use SIWE nonce |
| POST   | `/v1/setup`              | SIWE message  | verify + issue `cache_sk_` key |
| POST   | `/v1/revoke`             | Bearer        | revoke the presenting key |
| POST   | `/v1/chat/completions`   | Bearer        | Venice mirror, quota-metered |
| GET    | `/v1/account`            | Bearer        | depositor quota + usage dashboard |
| GET    | `/health`                | none          | liveness |

`POST /v1/setup` body: `{ "siweMessage": string, "signature": string }`. The
SIWE message must carry the configured domain, `chainId` 8453, a server-issued
nonce, and a 5-minute `expirationTime`.

`POST /v1/chat/completions` is byte-compatible with Venice's OpenAI-style
endpoint (same request/response) for non-streaming requests. On quota
exhaustion it returns `402` with `{ error, quota, used, request_cost, remaining }`.

**Streaming is not supported in cache. v0.** Honest metering needs the cost in
the trailing usage block, so the upstream SSE must be buffered to its end before
billing — not yet implemented. Set `stream: false`; a `stream: true` request is
rejected with `501`. v0.1 will add real streaming. When a settled request pushes
a depositor past quota, the response carries `x-cache-quota-lockout: true` and
subsequent requests this epoch are rejected at the quota gate.

---

## Production deploy (future)

- **Service:** Railway (or similar). Single Node process, `npm start`.
- **Env vars:** see `.env.example`. Set a real `VENICE_API_KEY`, a private
  `BASE_RPC_URL`, and the deployed `VAULT_ADDRESS`.
- **Ledger:** persistent volume for the sqlite file (`LEDGER_DB_PATH`).
- **IPFS pinning:** replace the placeholder in `lib/merkle.ts`
  (`publishToIpfs`) with a real pinning service (web3.storage / Pinata).
- **On-chain root:** wire `merkle-publish` to submit the weekly root via
  `CacheUsageLogger` (Sprint 6).

---

## Security model

- Proxy is **open source**; metering is publicly auditable.
- **Weekly Merkle root** committed on-chain; **full ledger pinned to IPFS**.
- Anyone can re-derive the root from the pinned ledger and check it against the
  on-chain value → **fraud detection** for over-billing.
- API keys are stored only as `sha256` hashes; the raw key is shown once.
- Quota is mathematically bounded by public vDIEM balances → the backend cannot
  exceed a depositor's share.

---

## ⚠️ INFERRED / placeholder surfaces

These are **not** confirmed against live external APIs and are marked loudly in
code. They MUST be verified before production:

- **Venice pricing & cost basis** (`lib/venice.ts` `MODEL_PRICING`,
  `costFromUsageUsd`, `estimateCostUsd`) — placeholder USD-per-token rates;
  Venice may bill in compute units.
- **Venice request-id header** (`x-venice-request-id`) — assumed name.
- **Vault daily allowance source** (`lib/vault.ts` `vaultAllowanceForEpoch`) —
  read from env in v0; production should fetch live per epoch.
- **IPFS publishing** (`lib/merkle.ts` `publishToIpfs`) — writes a local JSON
  file and returns a synthetic `ipfs://` pointer; replace with real pinning.

## Hard constraints (v0)

- Local-only. No public endpoints, no real backend registration.
- No real Venice API key in tests — the offline stub is the default.
- Does not push on-chain, does not open PRs, does not modify deployed contracts.
