---
sidebar_position: 9
title: Contributing
---

# Contributing

See `CONTRIBUTING.md` at the root of the repository for the full guide. Key points:

## Quick start

```bash
git clone https://github.com/surplusdiem/cache
cd cache
npm install          # installs root dev tools and activates Husky pre-commit hook
```

## CI gates (must stay green)

| Gate | Command | Directory |
|---|---|---|
| Solidity tests | `forge test` | `contracts/` |
| Web build | `npm run build` | `web/` |
| Scripts typecheck | `npm run typecheck` | `scripts/` |

## Scope rules

- **Design/fork-test only.** No mainnet deploys, no secret rotation, no external posts.
- Demo video, token launch, chain expansion, Aave/Pendle listings → open an issue for Angus.
- All work stays on a branch. PRs require both CI gates green before merge.

## Branch strategy

| Branch | Purpose |
|---|---|
| `main` | Production-ready, CI green |
| `agent/tier*` | Agent buildout branches |
| `feat/*` | Feature development |
| `fix/*` | Bug fixes |

## Code style

- Solidity: Foundry defaults, `forge fmt`
- TypeScript: `tsc --noEmit` must pass (strict mode)
- No inline comments explaining *what* the code does — name things well instead
- No placeholder TODOs in committed code
