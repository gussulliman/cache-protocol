# cache. — web

The front-end for the cache. DIEM vault: a Next.js (App Router) app using
wagmi + RainbowKit for wallet connectivity and viem for on-chain reads.

## Develop

```bash
npm install
npm run dev      # http://localhost:3000 (Turbopack)
npm run build    # production build
npm run lint     # eslint (next lint)
```

### Environment

Set these in `.env.local` (none are secret — all are public, client-exposed):

| Var | Purpose |
| --- | --- |
| `NEXT_PUBLIC_VAULT_ADDRESS` | Deployed DiemVault address. Unset/zero ⇒ UI shows "vault not configured" empty states. |
| `NEXT_PUBLIC_BASE_RPC_URL` | Base mainnet RPC (defaults to the public `https://mainnet.base.org`). |
| `NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID` | WalletConnect Cloud project id for RainbowKit. |

## Security headers

`next.config.ts` applies a baseline set of hardening headers to every response
(`X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`,
`Referrer-Policy: strict-origin-when-cross-origin`, and a `Permissions-Policy`
that drops camera/microphone/geolocation and opts out of FLoC).

A full restrictive `Content-Security-Policy` is intentionally **not** set yet:
RainbowKit / WalletConnect open wallet pop-ups and inject inline styles, so a
`script-src`/`default-src` CSP needs a careful per-connector audit before it can
ship without breaking the connect flow. `frame-ancestors 'none'` (delivered via
`X-Frame-Options`) is the clickjacking-relevant slice and is safe today.

## Future API routes (CORS gotcha)

This app is currently **static / client-only** — every on-chain read happens in
the browser via the user's wallet RPC. There are no `/api/*` routes, so CORS is
a non-issue today: Vercel serves static assets with a permissive
`access-control-allow-origin: *`, which is fine for fonts, images, and JS chunks
that are meant to be publicly cacheable.

**The gotcha:** the moment we add a Next.js Route Handler under `web/app/api/*`
(e.g. a pricer-decisions feed, a server-side cache of vault events, or anything
holding a server secret), that default `*` origin is **no longer acceptable**.
An API route that returns data or accepts mutations must set an explicit,
allow-listed `Access-Control-Allow-Origin` (our own origin — not `*`) and the
matching `Vary: Origin` / preflight (`OPTIONS`) handling. Do **not** rely on the
inherited static-asset CORS behaviour for API routes; set the header explicitly
per-route (or in `next.config.ts` `headers()` scoped to `source: "/api/:path*"`).
