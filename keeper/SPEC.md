# Keeper Workspace — Trustless Harvest Keeper Spec

## Overview

This workspace replaces the EOA (externally-owned account) keeper in the DiemVault harvest
pipeline with a **MetaMask Smart Account** (ERC-4337) whose execution rights are scoped by an
**ERC-7715 permission grant**, relayed on-chain by the **1Shot service** on a cron schedule.

The result is a keeper that:
- Holds no private key in Railway after the rotation is complete
- Can only call `harvest()` on the whitelisted vault address (nothing else)
- Has gas budgeted and paid by the Smart Account itself (funded once via the Safe)
- Is fully auditable on-chain: every harvest UserOperation is visible in the bundler mempool

---

## 1. MetaMask Smart Accounts Kit

### What It Is

MetaMask Smart Accounts Kit is an SDK built on top of the **ERC-4337** account abstraction
standard. It wraps the Safe{Core} protocol (Safe proxy contracts) with a MetaMask-flavoured
interface and adds native support for the **ERC-7715 permission delegation** framework.

A Smart Account is a contract wallet deployed on-chain. It exposes the ERC-4337
`validateUserOp` / `executeUserOp` interface and can hold ETH/ERC-20 for gas payments.

### Deployment on Base (chain ID 8453)

Smart Account deployment uses the **counterfactual deployment** pattern:

1. **Compute the future address** — `CREATE2` address derived from `(factory, salt, initCode)`.
   The factory used for MetaMask-compatible Safe proxies is the Safe Proxy Factory:
   `0x9406Cc6185a346906296840746125a0E44976454` (canonical Safe 1.3.0 proxy factory on Base).

2. **Check if deployed** — call `publicClient.getCode(address)` and check for `"0x"`.

3. **Deploy via `createAccount(owner, salt)`** — if not deployed, submit a tx calling
   `factory.createAccount(ownerAddress, salt)`. The factory uses CREATE2 internally so
   the resulting address is identical to the pre-computed one.

4. **Fund the Smart Account** — send a small ETH amount (≈0.01 ETH for gas reserves) to the
   counterfactual address *before* deploying. The EntryPoint can deduct prefund from the
   account on first UserOperation execution.

### Initialization

The Smart Account's `initialize(owner)` function is encoded into the `initCode` field of the
first UserOperation. When the EntryPoint processes a UserOperation for an undeployed account
it calls `initCode` (factory + calldata) as a sub-call before executing the user operation.
After that first op, the account is permanently deployed.

EntryPoint address on Base: `0x5FF137D4b0FDCD49DcA30c7CF57E578a026d2789` (ERC-4337 v0.6).

---

## 2. ERC-7715 Permission Scope for `harvest()`

ERC-7715 defines a JSON structure for granting a **signer** (here: the 1Shot relayer key) the
right to perform specific on-chain actions on behalf of an **account** (here: the Smart Account).

### Permission Payload

```jsonc
{
  "chainId": "0x" + (8453).toString(16),         // "0x20f5" — Base mainnet
  "account": "<SMART_ACCOUNT_ADDRESS>",           // The ERC-4337 SA that holds the permission
  "signer": {
    "type": "account",
    "data": { "address": "<ONE_SHOT_RELAYER_KEY>" }
  },
  "permissions": [
    {
      "type": "contract-call",
      "data": {
        "address": "${VAULT_ADDRESS}",             // DiemVault on Base
        "abi": [
          "function harvest(uint256 amountIn) external returns (uint256)"
        ],
        "functions": [
          {
            "functionName": "harvest",
            "selector": "0xddc63262",             // keccak256("harvest(uint256)")[0:4]
            "policies": [
              {
                // No ETH value may accompany the call
                "type": "call-with-value-lt",
                "data": { "limit": "0x0" }
              },
              {
                // Max 144 calls per day (one per 10 min) — safety ceiling
                "type": "usage-limit",
                "data": { "limit": 144 }
              },
              {
                // Permission valid for 365 days from grant time
                "type": "time-limit",
                "data": {
                  "validAfter": "<UNIX_TIMESTAMP_OF_GRANT>",
                  "validUntil": "<UNIX_TIMESTAMP_OF_GRANT + 31536000>"
                }
              }
            ]
          }
        ]
      }
    }
  ],
  "expiry": "<UNIX_TIMESTAMP_OF_GRANT + 31536000>"
}
```

### Field Notes

| Field | Value | Rationale |
|-------|-------|-----------|
| `selector` | `0xddc63262` | `keccak256("harvest(uint256)")[0:4]` — locks to this exact function |
| `call-with-value-lt` limit | `0` | harvest never needs ETH value; zero prevents accidental drains |
| `usage-limit` | 144/day | One per 10 min ceiling; actual Railway cron runs every 30 min |
| `time-limit` | 365 days | Auto-expires; rotate annually or when keeper changes |
| `address` | `${VAULT_ADDRESS}` | Only this vault — not a wildcard. Multi-vault: add separate permission entries |

### Vault Address Allow-list

The permission `address` field is a **single vault contract**, not a wildcard. To support
multiple vaults in future, add one `contract-call` permission entry per vault inside the
`permissions` array. The ERC-7715 framework enforces that the relayer can only call the exact
addresses enumerated in the grant.

---

## 3. 1Shot Relayer

### What It Is

1Shot is a gasless relay service. It accepts a signed `UserOperation` (ERC-4337) or a
signed ERC-7715 permission + calldata bundle, and submits it through an ERC-4337 bundler on
the target chain. The caller only needs an API key — no private key, no gas ETH on the
calling server.

### How the Cron Triggers It

```
Railway cron (every 30 min)
  → tsx scripts/relay-harvest.ts
      → read vault state (publicClient.readContract)
      → if USDC balance >= $1: construct UserOperation calldata
      → POST https://1shot.io/api/v1/execute
          body: { userOp, signature, chainId, permissionId }
      → log returned txHash
```

The Railway cron service holds only the `ONE_SHOT_API_KEY` — no operator private key is
needed after rotation.

### Who Pays Gas

The Smart Account itself pays gas. Before rotation, the Safe multi-sig sends a one-time ETH
deposit to the Smart Account address. The account's ETH balance is the gas tank. 1Shot charges
the UserOperation's `maxFeePerGas` against the Smart Account's on-chain ETH, not against the
relayer. The Safe can top up the Smart Account balance periodically via a batch Safe tx.

### Where Execution Lands

1Shot routes the UserOperation to an ERC-4337 bundler (e.g. Pimlico, Alchemy) which submits
the resulting transaction to the Base mempool. Final settlement is a standard Base L2
transaction referencing the EntryPoint contract. The Harvested event is emitted by the vault
and visible in any Base explorer (Basescan / Blockscout).

---

## 4. Migration Plan

### Step 1 — Deploy the Smart Account

Run `pnpm deploy-smart-account --deploy` with `OPERATOR_PRIVATE_KEY` set to the current
keeper EOA (or any funded Base account). Record the Smart Account address.

Fund the Smart Account: send ≥0.01 ETH from the Safe to the Smart Account address so it can
pay bundler gas.

### Step 2 — Grant ERC-7715 Permission

Run `pnpm grant-permission`. This generates a signed ERC-7715 permission payload scoped to
`harvest()` on the vault. Submit the payload to the MetaMask delegation framework (or 1Shot's
permission registration endpoint). Record the `permissionId` returned — this goes into
Railway env as `ONE_SHOT_PERMISSION_ID`.

### Step 3 — Rotate the Keeper on the Vault via the Safe

Run `pnpm rotate-keeper <SMART_ACCOUNT_ADDRESS>`. This outputs Safe Transaction Builder JSON.

Import the JSON at **app.safe.global** and have the required Safe signers approve + execute.
This calls `vault.setKeeper(smartAccountAddress)`, transferring on-chain keeper rights from
the EOA to the Smart Account.

Verify: `publicClient.readContract({ functionName: "keeper" })` should return the Smart
Account address.

### Step 4 — Decommission the Old EOA Keeper in Railway

In the Railway project dashboard:
1. Update the `relay-harvest` service to use `scripts/relay-harvest.ts` (no private key
   needed; only `ONE_SHOT_API_KEY`).
2. Remove `OPERATOR_PRIVATE_KEY` from Railway env vars.
3. The old keeper Railway service (`harvest.ts`) can be disabled or deleted.
4. Confirm the next cron tick produces a successful 1Shot relay and on-chain harvest.

---

## 5. SDK Placeholders Note

The MetaMask Smart Accounts Kit and 1Shot SDK are referenced as **conceptual interfaces**
grounded in the ERC-4337 and ERC-7715 standards. The scripts in `scripts/` use `viem`
directly to construct the same data structures the SDKs would produce internally, making the
logic auditable and dependency-light.

Places marked `// NOTE: In production, use the MetaMask Smart Accounts Kit SDK...` or
`// TODO: wire real 1Shot API key` indicate where an SDK integration or production credential
should be substituted before go-live.
