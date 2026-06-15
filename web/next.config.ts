import type { NextConfig } from "next";
import path from "node:path";

// Baseline security headers applied to every response.

/// Origin of an env-configured URL, or null if unset/unparseable. Used to let
/// the CSP follow wherever the RPC/proxy are pointed without hand-editing.
function envOrigin(name: string): string | null {
  const v = process.env[name];
  if (!v) return null;
  try {
    return new URL(v).origin;
  } catch {
    return null;
  }
}

// Everything the dapp legitimately talks to. The XSS threat that matters here
// is exfiltration of the inference API key from localStorage/memory — an
// attacker's script needs a network call to somewhere they control, and
// connect-src is the directive that closes that door.
const connectSrc = [
  "'self'",
  envOrigin("NEXT_PUBLIC_BASE_RPC_URL") ?? "https://mainnet.base.org",
  "https://mainnet.base.org", // wagmi fallback transport
  envOrigin("NEXT_PUBLIC_PROXY_BASE_URL") ?? "http://localhost:3000",
  envOrigin("NEXT_PUBLIC_STATS_FEED_URL"),
  "https://base.publicnode.com", // wagmi client default transport
  // WalletConnect v2: wss relay + https explorer/pulse/verify APIs.
  "wss://relay.walletconnect.com",
  "wss://relay.walletconnect.org",
  "https://*.walletconnect.com",
  "https://*.walletconnect.org",
  // Coinbase wallet SDK (RainbowKit default connector set).
  "https://keys.coinbase.com",
  "https://cca-lite.coinbase.com",
].filter(Boolean);

// Full policy. Shipped REPORT-ONLY first (see below): RainbowKit/WalletConnect
// touch enough third-party surface that we observe violations in the console
// across a real connect → deposit → withdraw → inference pass before
// enforcing. Flip by moving CSP_FULL to the "Content-Security-Policy" key.
// script-src keeps 'unsafe-inline' because the statically-prerendered pages
// embed Next's bootstrap inline; a nonce-based policy would force every route
// dynamic. Remote-script injection and exfil targets are still closed off.
const CSP_FULL = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'", // RainbowKit injects inline styles
  "img-src 'self' data: blob: https:", // ENS avatars + wallet icons live anywhere
  "font-src 'self' data:",
  `connect-src ${connectSrc.join(" ")}`,
  "frame-src https://verify.walletconnect.com https://verify.walletconnect.org",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

// The slice of CSP that cannot break wallet flows (no plugins, no forms, no
// embedding, no <base> tag anywhere in the app) — enforced immediately.
const CSP_ENFORCED = [
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const securityHeaders = [
  // Enforced now: the zero-breakage CSP slice.
  { key: "Content-Security-Policy", value: CSP_ENFORCED },
  // Observe-then-enforce: full policy reports violations without blocking.
  { key: "Content-Security-Policy-Report-Only", value: CSP_FULL },
  // Block this site from being framed (clickjacking defence). Redundant with
  // frame-ancestors above; kept for ancient-browser support.
  { key: "X-Frame-Options", value: "DENY" },
  // Stop browsers from MIME-sniffing a response away from its declared type.
  { key: "X-Content-Type-Options", value: "nosniff" },
  // Send the origin (not the full path/query) on cross-origin navigations.
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  // Drop powerful features we never use; `interest-cohort=()` opts out of FLoC.
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=(), interest-cohort=()",
  },
];

const nextConfig: NextConfig = {
  // The repo root now carries a package-lock.json (for Husky), so Next would
  // otherwise warn about inferring the workspace root from multiple lockfiles.
  // Pin the file-tracing root to this app directory.
  outputFileTracingRoot: path.join(__dirname),
  // Apply the baseline security headers to all routes.
  async headers() {
    return [
      {
        source: "/:path*",
        headers: securityHeaders,
      },
    ];
  },
  // wagmi v2 pulls in optional connector deps we don't use. Marking them as externals
  // silences "module not found" warnings without affecting runtime behavior.
  webpack: (config) => {
    config.externals.push("pino-pretty", "lokijs", "encoding", "accounts");
    return config;
  },
};

export default nextConfig;
