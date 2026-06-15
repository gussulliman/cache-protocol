# Web revamp — `web/` (cache. / SurplusDiem dapp)

Branch: `agent/web-revamp`. Scope was a visual + data tidy-up of the Next.js
dapp. The brand look defined in [BRAND.md](BRAND.md) was kept exactly — no new
colours, fonts, gradients, or copy tone. The work was consistency and honest
empty states, not a redesign.

Touched files live entirely under `web/` (plus this summary). No contracts,
scripts, proxy, or `cache-antseed-node` changes. No pushes, deploys, or secrets.

## Definition of done — status

| Check | Result |
| --- | --- |
| `cd web && npx tsc --noEmit` | ✅ passes (exit 0) |
| `cd web && npx vitest run` | ✅ 14 tests pass (2 files) |
| `cd web && npm run build` | ✅ passes (exit 0, 12/12 static pages) |
| Every page renders the unified nav | ✅ all 6 pages use `<Header />` |

> Build note: the build prints a non-fatal webpack warning about
> `@react-native-async-storage/async-storage` coming from the MetaMask
> connector inside RainbowKit. It is pre-existing (the connector is pulled in by
> `ConnectButton`), is a warning not an error, and the build completes
> successfully. No change of mine introduced it.

## Changes per file

### `web/components/Header.tsx` — unified, single header (req 1, 2, 5)
- **Removed the `variant` prop entirely.** Previously there were two divergent
  navbars: a `"vault"` variant (wallet pill + desktop-only nav, no Vault link)
  and a `"manifesto"` variant (always-visible nav with a Vault link, **no**
  wallet pill). Every page now renders the exact same chrome.
- Single canonical nav array: **Vault → `/`**, **Analytics → `/dashboard`**,
  **Inference**, **Contracts**, **Manifesto**. The wallet pill (`ConnectButton`)
  now shows on every page.
- **Added the "Analytics" link → `/dashboard`** (req 2), replacing the old
  "Dashboard" label, visible on every page.
- Active-route highlighting via `usePathname()` (exact match for `/`, prefix
  match for the rest) — the current page's link renders in `text` white with
  `aria-current="page"`.
- **Mobile nav fixed:** the old `"vault"` variant hid the nav on small screens
  entirely (`hidden md:flex`), so mobile users on the vault page had no
  navigation. Added a second, horizontally-scrollable nav row that shows only on
  mobile (`md:hidden`), so every page keeps full navigation on small screens.

### `web/components/Footer.tsx` — nav parity (req 1, 5)
- Footer link row expanded from `Manifesto · Contracts` to the full
  `Vault · Analytics · Inference · Contracts · Manifesto`, mirroring the header
  so navigation is consistent top and bottom. Made the row `flex-wrap` so it
  doesn't overflow on narrow screens. GitHub link still intentionally omitted
  (repo private). "built with ♥ by STU" line unchanged.

### `web/app/page.tsx` (Vault) — `<Header variant="vault" />` → `<Header />`
- No other changes; layout already conformed to the brand.

### `web/app/manifesto/page.tsx`, `web/app/contracts/page.tsx`, `web/app/architecture/page.tsx`
- Each `<Header variant="manifesto" />` → `<Header />`. These pages now also show
  the wallet pill (part of the unified header). No content/copy changes.

### `web/app/inference/page.tsx` — `<Header variant="vault" />` → `<Header />`
- No other changes; `InferenceClient` untouched.

### `web/app/dashboard/page.tsx` (Analytics) — biggest change (req 3, 4, 5)
- Header uses unified `<Header />` (was `variant="manifesto"`).
- **Heading hierarchy:** added a proper page header block — small uppercase
  "Analytics" label + a Bebas Neue display headline ("On-chain activity") + a
  one-line muted description of what the page is (read-only, ~35-day window).
  Brings it in line with the manifesto/contracts/architecture pages.
- **New Revenue section (req 3), all client-side** via the new `useVaultRevenue`
  hook. Shows:
  - **Cumulative revenue** stat — sum of USDC paid into the vault over the
    window.
  - **Unharvested USDC** stat — the vault's current live USDC balance (proceeds
    received but not yet swapped to DIEM).
  - **Payouts** stat — count of inflow transactions.
  - A **payouts table** (When · From · USDC in · Tx) of each USDC `Transfer`
    into the vault, newest first, with Basescan tx links.
- **Pricer decisions + Active offers tables (req 4)** now read the real
  off-chain feed via `useStatsFeed()` (see `lib/stats.ts`). They fetch
  `/stats.json`; on a 404 (the backend hasn't published yet) they render a clean,
  honest **"Feed coming online — the backend hasn't published … yet."** empty
  state. No fabricated rows. A served-but-empty feed shows "No … in the latest
  feed."
- **Formatting/consistency:** the `Table` helper now wraps its grid in an
  `overflow-x-auto` container with an optional `minWidth`, so the wide
  multi-column tables (pricer 8-col, offers 6-col, redemption lifecycle) scroll
  horizontally on mobile instead of crushing. Fixed two invalid Tailwind colour
  classes that mapped to nothing (`text-caution`, `text-negative`) → the real
  tokens `text-danger` / `text-positive`.
- Removed the now-unused imports of the deleted stub hooks.

### `web/lib/hooks.ts` — added on-chain revenue, removed stubs (req 3)
- **Added `useVaultRevenue()`** following the existing wagmi/viem patterns
  (`usePublicClient` + `getContractEvents`, plus a `useReadContract` for the live
  balance). It reads ERC-20 `Transfer` events on **USDC**
  (`0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`) filtered to `to == vault`
  (`VAULT_ADDRESS`, the canonical `0xa5A9…1cd2`), over the same ~35-day block
  window the other activity hooks use; resolves block timestamps once per block;
  and exposes `inflows`, `cumulativeUsdc`, `unharvestedUsdc`, and loading flags.
  Added `UsdcInflow` / `VaultRevenue` types.
- Imported `USDC_ADDRESS` from `lib/wagmi`.
- **Removed the two fake stub hooks** `usePricerLog()` and `useActiveOffers()`
  (which returned hardcoded `[]`) and their types — moved to `lib/stats.ts` and
  reworked to read the real feed.

### `web/lib/stats.ts` — new file (req 4)
- New, deliberately chain-free module (no wagmi/viem) so it is trivially
  unit-testable. Exports `useStatsFeed()`, which fetches `/stats.json` once on
  mount and returns `{ status, decisions, offers, generatedAt }` where `status`
  is `"loading" | "live" | "offline"`. A 404, network error, or malformed JSON
  all resolve to `"offline"` with empty arrays. Also re-homes the
  `PricerDecision` and `ActiveOffer` types.

### `web/lib/abi.ts` — `Transfer` event (req 3)
- Added the standard ERC-20 `Transfer(from, to, value)` event to `erc20Abi` so
  `useVaultRevenue` can read USDC inflows via `getContractEvents`.

### `web/tests/stats.test.tsx` — new test (DoD)
- Five tests for `useStatsFeed`: initial loading state, 404 → offline, served
  feed → live with parsed decisions/offers, network/parse error → offline, and a
  feed missing the arrays → live with empty arrays. Fetch is stubbed; no chain.

## What was deliberately NOT changed
- No brand tokens, fonts, colours, spacing scale, or copy tone changed.
- No fake/sample data anywhere — every empty state is honest.
- No contracts, scripts, proxy, or `cache-antseed-node` files touched.
- The pre-existing untracked file `cache-antseed-node/src/index.ts.canarybak`
  was left alone (out of scope).
