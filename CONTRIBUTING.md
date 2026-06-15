# Contributing to cache.

Thank you for your interest in contributing. This document covers build instructions,
test commands, branch strategy, and code style for all workspaces in the monorepo.

---

## Workspaces

```
cache/
├── contracts/       Foundry — Solidity smart contracts
├── scripts/         Node.js — off-chain keeper and monitoring scripts
├── keeper/          Node.js — Smart Account keeper (MetaMask + 1Shot)
├── web/             Next.js — vault UI
└── tools/           Shared dev tooling (Husky git hooks)
```

---

## Quick start (fresh clone)

```bash
# 1. Install root tooling — activates the pre-commit hook
npm install

# 2. Contracts
cd contracts
forge build

# 3. Scripts
cd ../scripts
npm install
cp .env.example .env   # fill in required env vars

# 4. Keeper
cd ../keeper
npm install
cp .env.example .env

# 5. Web UI
cd ../web
npm install
cp .env.local.example .env.local   # fill in env vars
npm run dev
```

---

## Test commands

| Workspace | Command | What it runs |
|---|---|---|
| `contracts/` | `forge test --fork-url $BASE_RPC_URL` | All Solidity fork tests against Base mainnet |
| `contracts/` | `forge build` | Compile check |
| `scripts/` | `npm run typecheck` | TypeScript `tsc --noEmit` |
| `scripts/` | `npm test` | Pricer unit tests (node:test, no fork needed) |
| `keeper/` | `npm run typecheck` | TypeScript `tsc --noEmit` |
| `web/` | `npm run build` | Next.js production build |
| `web/` | `npm run lint` | ESLint |

**CI gates** (must all pass before merge):
1. `forge test` (`.github/workflows/contracts-test.yml`)
2. `npm run typecheck` in `scripts/` and `web/` (`.github/workflows/web-and-scripts-ci.yml`)

---

## Pre-commit hook

The repo uses Husky to run a pre-commit typecheck. After `npm install` at the repo root,
the hook is active. It typechecks whichever workspace (`scripts/` or `web/`) is touched
by the staged change. A commit with type errors will fail immediately.

Source: `tools/git-hooks/pre-commit.sh`. To reinstall: `npm run prepare` at root.

---

## Branch strategy

- Branch off `main` with `git checkout -b feat/short-description`
- One logical change per branch; keep diffs reviewable
- Commit messages follow the format: `type(scope): description`
  - `feat(tier2.1): ...`, `fix(web): ...`, `docs: ...`
- Open a PR against `main` when ready
- Do not merge your own PRs — a maintainer reviews and merges

---

## Code style

**TypeScript (scripts/ and keeper/):**
- Strict mode enabled; no `any` unless unavoidable + commented
- ESM modules (`.js` extension in imports for ESM compat)
- No unnecessary comments — name things clearly instead

**Solidity (contracts/):**
- Pragma `^0.8.26`
- NatSpec on public functions and events
- OZ for standard primitives (SafeERC20, Ownable, ReentrancyGuard)
- No `console.log` in production contracts (test files OK)

**React (web/):**
- Functional components only, no class components
- Tailwind for all styling; no inline `style={}` unless dynamic
- Server components where possible, client components for interactive state

---

## Environment variables

Each workspace has an `.env.example` listing required vars. Never commit real values.
Secrets are managed by Angus in Railway (scripts/keeper) and Vercel (web).

---

## Scope rules

Do not:
- Push directly to `main`
- Make the GitHub repo public (Angus does this)
- Deploy contracts to mainnet (Angus does this)
- Post anywhere as "cache" (Stu/Angus handles external comms)
- Sign Safe transactions or rotate production secrets

For questions, open an issue or reach out to the maintainers.
