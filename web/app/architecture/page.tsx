import type { Metadata } from "next";
import { Header } from "@/components/Header";
import { Footer } from "@/components/Footer";

/// /architecture — plain-language trust model for cache., with a dedicated
/// section on the HYBRID inference mode the /inference page exposes. The full
/// system + sequence diagrams live in `agent/cache-architecture.md` (mermaid);
/// this page summarises them for depositors who land from the inference footer.

export const metadata: Metadata = {
  title: "Architecture — cache.",
  description:
    "How cache. works end to end — the vault, the autonomous seller, and the HYBRID inference mode that meters free inference against your vDIEM share.",
};

export default function ArchitecturePage() {
  return (
    <>
      <Header />

      <main className="max-w-manifesto mx-auto px-6 md:px-10 pt-16 md:pt-24 pb-24 text-md leading-[1.65]">
        <h1 className="text-2xs text-muted uppercase tracking-label mb-10">Architecture</h1>

        <p className="font-display text-4xl md:text-5xl leading-[1.05] tracking-wordmark text-text mb-14">
          One vault,<br />
          two ways to use it.
        </p>

        <p className="mb-5">
          cache. is an ERC-4626 vault on Base. You deposit DIEM; the vault stakes
          it on Venice and resells the daily inference allowance, compounding the
          proceeds back into DIEM. That is the <em>sell-side</em> path — the
          default, and the only one your deposit needs.
        </p>
        <p className="mb-5 text-muted">
          HYBRID mode adds a second path: instead of selling <em>all</em> of your
          share of the daily allowance, you can spend part of it yourself, as
          inference, for free.
        </p>

        <h2 className="font-display text-2xl tracking-wordmark mt-14 mb-4 uppercase">
          How HYBRID inference works
        </h2>
        <p className="mb-5">
          Every depositor holds vDIEM — their ERC-4626 share of the vault. The
          vault has a fixed daily Venice allowance in USD. Your free inference
          quota for the day is simply your pro-rata slice of that allowance:
        </p>
        <pre className="text-sm text-subtle border border-border rounded-input p-4 mb-5 whitespace-pre-wrap mono">
          {`quotaUsd = (your vDIEM / total vDIEM) × vaultDailyAllowanceUsd`}
        </pre>
        <p className="mb-5">
          The split is measured at a fixed snapshot — the block at the start of
          each UTC day — so it can&apos;t be gamed intra-day. Whatever you
          don&apos;t spend stays in the sell-side path and still earns yield.
          Nothing about HYBRID mode changes your vDIEM or your ability to redeem.
        </p>

        <h2 className="font-display text-2xl tracking-wordmark mt-14 mb-4 uppercase">
          The proxy, and what it can&apos;t do
        </h2>
        <ol className="pl-5 text-muted list-decimal mb-5">
          <li className="mb-2">
            You sign one SIWE message to prove you hold vDIEM. In exchange the
            proxy issues a bearer API key. That is the only signature inference
            ever needs — every later request uses the key.
          </li>
          <li className="mb-2">
            The key is shown once and stored only in your browser, encrypted at
            rest with a key derived from a wallet signature. That encryption
            protects a copied browser-storage blob — it is not a secrets vault,
            so treat the key like a password. It never touches a server we run
            beyond the request it authorizes.
          </li>
          <li className="mb-2">
            The proxy mirrors Venice&apos;s API and meters each request against
            your remaining daily quota. It can refuse you past your quota; it
            cannot move your DIEM, mint or burn vDIEM, or touch the vault.
          </li>
          <li className="mb-2">
            Usage is committed weekly as an on-chain Merkle root, with the leaves
            published to IPFS — so you can independently verify the bytes the
            proxy charged you for.
          </li>
        </ol>

        <h2 className="font-display text-2xl tracking-wordmark mt-14 mb-4 uppercase">
          The full picture
        </h2>
        <p className="mb-5">
          The complete system — the autonomous Smart Account that harvests and
          settles, the AntSeed seller delegation, the 1Shot gas relayer, and the
          end-to-end sequence diagrams — is documented as mermaid diagrams in the
          repository:
        </p>
        <p className="mb-5 mono text-sm text-muted">agent/cache-architecture.md</p>
        <p className="mb-5 text-subtle text-sm">
          That file is the canonical reference; this page is the depositor-facing
          summary the inference flow links to.
        </p>

        <hr className="border-0 border-t border-border my-16" />

        <div className="text-subtle text-sm leading-[1.6] italic">
          Simplicity at the front, machinery at the back.
          <div className="mt-3 font-wordmark not-italic tracking-wordmark text-text text-xl">
            cache<span aria-hidden>.</span>
          </div>
        </div>
      </main>

      <Footer />
    </>
  );
}
