import type { Metadata } from "next";
import { Header } from "@/components/Header";
import { Footer } from "@/components/Footer";

/// Canonical on-chain addresses for the cache. deployment on Base mainnet.
/// This page is the single source of truth a depositor can use to verify they
/// are interacting with the real contracts before sending funds. Everything
/// here is public and immutable; no wallet connection required.
///
/// The vault address below is INTENTIONALLY hardcoded rather than read from
/// NEXT_PUBLIC_VAULT_ADDRESS — this page is the independent cross-check against
/// whatever the deployment env is wired to. If the two ever disagree, we render
/// a do-not-deposit warning instead of silently echoing the env value.

export const metadata: Metadata = {
  title: "Contracts — cache.",
  description: "Official on-chain addresses for the cache. vault on Base.",
};

type ContractEntry = {
  name: string;
  address: `0x${string}`;
  what: string;
  /// Where the primary "view" link points. Most go to Basescan; the Safe goes
  /// to the Safe web app.
  link: "basescan-address" | "basescan-token" | "safe";
};

/// token0 = USDC (6dp), token1 = DIEM (18dp).
const CHAIN = "base";

/// The one true DiemVault on Base mainnet (deploy broadcast 8453/run-latest).
const CANONICAL_VAULT = "0xa5A9E6D38Ff4b20e99f80039eD637EE1CC521cd2" as const;

/// True when this deployment's env points the dapp at a DIFFERENT vault than
/// the canonical one listed on this page — a misconfiguration (or worse).
/// Reads process.env directly rather than importing lib/wagmi: this is a
/// server component, and the wagmi module pulls in client-only RainbowKit
/// code (getDefaultConfig) that breaks the build here. Same env var, same
/// build-time inlining, so the two can't disagree.
const ENV_VAULT = process.env.NEXT_PUBLIC_VAULT_ADDRESS;
const vaultMismatch =
  !!ENV_VAULT &&
  ENV_VAULT !== "0x0000000000000000000000000000000000000000" &&
  ENV_VAULT.toLowerCase() !== CANONICAL_VAULT.toLowerCase();

const CONTRACTS: { group: string; note?: string; entries: ContractEntry[] }[] = [
  {
    group: "Core",
    entries: [
      {
        name: "DiemVault",
        address: CANONICAL_VAULT,
        what: "The vault. ERC-4626 over DIEM, with async (batched) redemptions and ERC-1271 signing so it can authenticate to Venice. Deposit DIEM here; receive vDIEM shares. Safe-owned, no admin escape hatch.",
        link: "basescan-address",
      },
      {
        name: "DIEM",
        address: "0xF4d97F2da56e8c3098f3a8D538DB630A2606a024",
        what: "Venice's DIEM token (18 decimals). One DIEM stakes to ~$1/day of inference credit. The vault's underlying asset.",
        link: "basescan-token",
      },
      {
        name: "USDC",
        address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        what: "Circle USDC on Base (6 decimals). What inference sales settle in before the vault swaps the proceeds back into DIEM at harvest.",
        link: "basescan-token",
      },
    ],
  },
  {
    group: "Aerodrome SlipStream",
    note: "Used by harvest() to swap USDC proceeds back into DIEM. The vault trades against the USDC/DIEM concentrated-liquidity pool via the router, quoting expected output through the quoter for slippage protection.",
    entries: [
      {
        name: "SwapRouter",
        address: "0xBE6D8f0d05cC4be24d5167a3eF062215bE6D18a5",
        what: "Aerodrome SlipStream router. Executes the USDC → DIEM swap during harvest.",
        link: "basescan-address",
      },
      {
        name: "Quoter",
        address: "0x254cF9E1E6e233aa1AC962CB9B05b2cfeAaE15b0",
        what: "Quotes expected swap output off-chain/on-chain so harvest can enforce its max-slippage bound.",
        link: "basescan-address",
      },
      {
        name: "USDC/DIEM pool",
        address: "0xBc3231036Ee1ECa03E5F67FEceDC640D21610823",
        what: "The concentrated-liquidity pool the swap routes through. token0 = USDC (6dp), token1 = DIEM (18dp). Also read for the cosmetic DIEM/USD spot price shown in the UI.",
        link: "basescan-address",
      },
    ],
  },
  {
    group: "Ownership & gating",
    entries: [
      {
        name: "Safe (vault owner)",
        address: "0xC3E9EF0fE9C7FEfb20e8847eB280f5457Fa3aaE2",
        what: "The multisig that owns the vault. The only address that can call admin functions (setKeeper, setAuthorizedSigner, setDepositCap, …). It cannot withdraw depositor funds — there is no such function.",
        link: "safe",
      },
      {
        name: "sVVV",
        address: "0x321b7ff75154472B18EDb199033fF4D116F340Ff",
        what: "Staked VVV. The vault holds a small balance purely to satisfy Venice's API-key gate (the threshold that unlocks programmatic key generation). Not an investment position.",
        link: "basescan-token",
      },
    ],
  },
];

function hrefFor(entry: ContractEntry): string {
  switch (entry.link) {
    case "safe":
      return `https://app.safe.global/home?safe=base:${entry.address}`;
    case "basescan-token":
      return `https://basescan.org/token/${entry.address}`;
    case "basescan-address":
    default:
      return `https://basescan.org/address/${entry.address}`;
  }
}

function linkLabel(entry: ContractEntry): string {
  return entry.link === "safe" ? "Safe app ↗" : "Basescan ↗";
}

export default function ContractsPage() {
  return (
    <>
      <Header />

      <main className="max-w-manifesto mx-auto px-6 md:px-10 pt-16 md:pt-24 pb-24 leading-[1.65]">
        <h1 className="text-2xs text-muted uppercase tracking-label mb-10">
          Contracts
        </h1>

        <p className="font-display text-4xl md:text-5xl leading-[1.05] tracking-wordmark text-text mb-8">
          Verify before
          <br />
          you deposit.
        </p>

        <p className="text-muted mb-4">
          Every address cache. interacts with on Base mainnet, in the open.
          Check what your wallet is about to touch against this list — the only
          contract that holds your funds is the{" "}
          <span className="text-text">DiemVault</span>, and it has no admin
          escape hatch.
        </p>
        <p className="text-subtle text-sm mb-14">
          All addresses are on Base ({CHAIN}). Cross-check the vault address with
          the manifesto and the deployment commit before sending anything.
        </p>

        {vaultMismatch && (
          <div
            role="alert"
            className="mb-14 p-5 border border-current text-danger text-sm leading-[1.6]"
          >
            <span className="font-medium uppercase tracking-label text-2xs block mb-2">
              Configuration mismatch — do not deposit
            </span>
            This deployment is configured to transact with{" "}
            <span className="mono break-all">{ENV_VAULT}</span>, which is{" "}
            <span className="font-medium">not</span> the canonical DiemVault
            listed below. Either this is a staging build or something is wrong.
            Do not sign anything until the addresses agree.
          </div>
        )}

        {CONTRACTS.map((section) => (
          <section key={section.group} className="mb-12">
            <h2 className="font-display text-2xl tracking-wordmark mb-3 uppercase">
              {section.group}
            </h2>
            {section.note && (
              <p className="text-muted text-sm leading-[1.6] mb-5">
                {section.note}
              </p>
            )}

            <div className="border-t border-border">
              {section.entries.map((entry) => (
                <div
                  key={entry.address}
                  className="py-5 border-b border-border"
                >
                  <div className="flex flex-col gap-1 md:flex-row md:items-baseline md:justify-between">
                    <div className="font-medium text-text">{entry.name}</div>
                    <a
                      href={hrefFor(entry)}
                      target="_blank"
                      rel="noreferrer"
                      className="mono text-xs text-muted hover:text-text transition-colors break-all"
                    >
                      {entry.address}
                      <span className="ml-2 whitespace-nowrap text-subtle">
                        {linkLabel(entry)}
                      </span>
                    </a>
                  </div>
                  <p className="text-muted text-sm leading-[1.6] mt-2 md:max-w-[60ch]">
                    {entry.what}
                  </p>
                </div>
              ))}
            </div>
          </section>
        ))}

        <p className="text-subtle text-sm mt-10">
          Addresses are immutable. If anything here ever disagrees with what
          your wallet shows, stop — do not sign.
        </p>
      </main>

      <Footer />
    </>
  );
}
