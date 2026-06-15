# Brand

> Stake DIEM. Earn DIEM. Sleep.

## Name

**Cache.** Wordmark always lowercase with a small amber period: `cache.`

The name carries:
- CPU cache — fast memory held close to compute
- Cache of supplies — accumulation, stockpile
- Phonetic kinship with "cash" — treasury
- Direct mapping to the thesis: accumulate inference

Project files, contracts, and code may still reference internal names (`DiemVault`, `vDIEM` token symbol). The product surface — UI, docs, marketing — is **cache.**

## Positioning

A serious instrument, not a casino. The UI should read like a piece of financial infrastructure that respects the user's time and capital — no gradients, no marketing copy, no "🚀" energy. Numbers are the hero. Whitespace does the heavy lifting.

Closest spiritual references: Morpho, Ethena, Spark, Vercel's product surfaces. Avoid: Aerodrome's density, anything Uniswap-pink, generic DeFi-green.

## Voice

- **Plain.** "Deposit DIEM" not "Provide liquidity to maximize your yield."
- **Numerate.** State exact values; don't round when the truth fits.
- **Calm.** No exclamation marks. No urgency cues.
- **Honest.** Surface risks alongside benefits. The withdrawal-cooldown disclosure belongs next to the redeem button, not buried.

If a sentence sounds like marketing, delete it.

## Color

Dark by default. Light mode deferred.

```
Background       #0A0A0B   near-black with a hint of warmth
Surface          #141416   cards / inputs
Surface-elevated #1C1C1F   modals, hover states
Border           #2A2A2F   1px, low contrast
Text             #F5F5F4   primary
Text-muted       #7A7A7A   labels, secondary
Text-subtle      #4A4A4A   placeholders, disabled

Accent           #F5B544   warm amber — used sparingly, only for:
                            - primary CTA buttons
                            - the current APY / share rate "hero" number
                            - active tab indicator
                            - the period in the wordmark `cache.`
                            (everything else is grayscale)

Positive         #6FCF97   yield-up indicator (small, restrained)
Negative         #E07A75   error states only
```

The amber comes from "diem" = day → daylight without being literal sun-iconography. Used at < 5% of the visible surface at any time.

## Typography

```
Wordmark         Major Mono Display          (Google Fonts, free, all-caps mono with rounded geometry)
Display & body   Geist Sans                  (Vercel's open-source grotesk)
Monospace        Geist Mono                  (numbers, addresses, tx hashes)
```

The wordmark is the only place Major Mono Display appears. It gives "cache." a strong, computery identity without affecting body text legibility.

- **Wordmark:** always lowercase, letter-spacing 0.08em, amber period.
- **All financial numbers use Geist Mono.** TVL, balances, APY, prices, gas. Non-negotiable.
- **Headings:** regular weight (400), never bold for size — increase size instead.
- **Body:** 15px / 1.5 line-height. Don't go smaller than 13px outside of monospace data tables.
- Tabular numerals on. `font-variant-numeric: tabular-nums;` — numbers line up vertically.

## Layout

- **Single column on mobile, two-column at lg breakpoint.** Action panel on the right, metrics/history on the left.
- **Max content width: 1080px for the vault; 680px for manifesto/text pages.** Center it. Don't let the page sprawl on widescreen.
- **Spacing scale: 4 / 8 / 12 / 16 / 24 / 32 / 48 / 64 px.** Don't invent intermediate values.
- **Borders, not shadows.** 1px `#2A2A2F` on cards. Shadows feel skeuomorphic and date fast.
- **No rounded "pills".** Slightly rounded corners (8px) on cards, 6px on inputs/buttons. No fully-rounded chips.

## Components (primitives)

The whole app is ~6 reusable primitives:

1. **Card** — bordered surface, 24px padding, 8px radius
2. **Stat** — label (xs muted) + value (lg mono) + optional delta (xs positive/negative)
3. **NumberInput** — mono, right-aligned, with "MAX" affordance and token symbol suffix
4. **Button** — primary (amber bg, black text), secondary (transparent + border), ghost (text-only)
5. **Tab** — text label, 1px bottom border, amber when active
6. **Row** — table-style key/value with mono value, used in lists like "Withdrawal queue"

That's the whole system. Anything that doesn't fit one of these gets pushed back on.

## What we don't do

- No hero gradients.
- No animated background blobs.
- No "Connect wallet to unlock!" empty states with sparkles.
- No emoji in product copy.
- No social-proof cards ("23 users deposited today").
- No claim-of-yield testimonials.
- No countdown timers.
- No dark patterns around the cooldown — say it plainly, twice if needed.

## Application surfaces

The full app fits on **three pages**:

### `/` — Vault

- Header: wordmark, network indicator, wallet pill
- Stats row: TVL · APY · Share rate · Your DIEM
- Action panel: tabs (Deposit / Withdraw) → input → button
- Below: withdrawal-queue position card (only if user has a pending request)
- Harvest history (most-recent first, ~5 rows)
- Footer: manifesto, contract, GitHub, docs

### `/manifesto` — About / mission

The text from [MANIFESTO.md](MANIFESTO.md). One column, 680px max. Pull-quote at top. Phases as bordered rows. Sign-off in the wordmark font.

### `/activity` — Optional

Full harvest history with pagination. Nice-to-have, not v0.

## Accessibility

- All amber-on-dark combos pass WCAG AA contrast (chosen `#F5B544` on `#0A0A0B`: ~10:1).
- Keyboard focus visible at all times — 1px amber outline, no soft shadow rings.
- Number inputs allow `Tab` from field to MAX to button without a mouse.
- Errors announced via `aria-live="polite"`.

## Tone test

Bad copy: "🚀 Earn yield on your DIEM with our auto-compounding vault!"
Good copy: "Deposit DIEM. The vault stakes it on Venice and sells the daily credit. You receive vDIEM."

Bad copy: "Your funds are safe — audited contracts, battle-tested code!"
Good copy: "Withdrawals are batched daily. From request to claim, expect 1–2 days."

If a sentence sounds like marketing, delete it.
