import { Header } from "@/components/Header";
import { Footer } from "@/components/Footer";

/// Manifesto. Per the puttowork-alignment brief, this page deliberately
/// avoids hard promises around token launches, yield, fees, buybacks or
/// DIEM-accumulation mechanics. Anything beyond "the vault as it exists
/// today" is framed as direction / possible / experimental.

type Phase = {
  name: string;
  title: string;
  body: string;
};

const phases: Phase[] = [
  {
    name: "Now",
    title: "The vault",
    body: "ERC-4626 on Base. Deposit DIEM, the vault stakes it on Venice and resells the daily inference allowance on inference marketplaces. USDC harvested is swapped back into DIEM. Conservative deposit cap, no emissions, no admin escape hatch.",
  },
  {
    name: "Direction",
    title: "Surplus, redirected",
    body: "If the vault is sustainably profitable beyond operating costs, the surplus may be directed toward longer-horizon positions in tokenised inference. The shape of that — what we hold, how we hold it, who decides — is open. We will show our work as we go.",
  },
  {
    name: "Endgame",
    title: "Protocol-Owned Inference",
    body: "Cache may evolve into a protocol that quietly accumulates inference exposure over years, on the bet that priced-by-the-token compute is the most important commodity of the next decade. This is a direction, not a guarantee. Anything beyond the vault you see today is experimental.",
  },
];

export default function ManifestoPage() {
  return (
    <>
      <Header />

      <main className="max-w-manifesto mx-auto px-6 md:px-10 pt-16 md:pt-24 pb-24 text-md leading-[1.65]">
        <h1 className="text-2xs text-muted uppercase tracking-label mb-10">
          Manifesto
        </h1>

        <p className="font-display text-4xl md:text-5xl leading-[1.05] tracking-wordmark text-text mb-14">
          Idle capital,<br />
          active inference.
        </p>

        <p className="mb-5">
          For most of computing&apos;s history, the scarce resource was
          storage, then compute, then bandwidth. None of those are scarce
          anymore. What is scarce — what will <em>stay</em> scarce — is the
          right to run intelligence.
        </p>

        <p className="mb-5">
          Inference is becoming the most important commodity of the next
          decade. We are early to it being priced as one.
        </p>

        <h2 className="font-display text-2xl tracking-wordmark mt-14 mb-4 uppercase">
          DIEM
        </h2>
        <p className="mb-5">
          Venice was the first to tokenise this. One DIEM gives its holder
          one dollar a day of API credit on top-tier models. The credit is
          daily — what isn&apos;t used within twenty-four hours is gone.
        </p>
        <p className="mb-5">
          Most DIEM holders don&apos;t use their full daily allowance. Some
          use a fraction. Some use none. The remainder evaporates.
        </p>
        <p className="mb-5 text-muted">That&apos;s the gap cache. lives in.</p>

        <h2 className="font-display text-2xl tracking-wordmark mt-14 mb-4 uppercase">
          What cache. does today
        </h2>
        <p className="mb-5">
          <strong className="font-medium">cache. is a vault.</strong> You
          deposit DIEM. The vault stakes it on Venice and resells the daily
          inference credit on inference marketplaces — Surplus Intelligence
          first, others as the ecosystem grows. The USDC earned is swapped
          back into DIEM. Your share of the vault, vDIEM, claims its slice
          of the underlying.
        </p>
        <p className="mb-5 text-muted">
          Put your inference to work.
        </p>
        <p className="mb-5">
          Think of it as an{" "}
          <strong className="font-medium">index fund for inference</strong>.
          You don&apos;t pick which model, which marketplace, which buyer, or
          which moment to sell into. You hold one position; the vault does the
          unglamorous work of putting otherwise-idle daily credit to work and
          compounding the proceeds back into the underlying. Simplicity at the
          front, machinery at the back.
        </p>
        <p className="mb-5">
          No leverage. No emissions token. No vote-locked governance
          theatre. The vault holds your DIEM staked on the public Venice
          contract; it has no power to drain you; it has no admin escape
          hatch.
        </p>

        <h2 className="font-display text-2xl tracking-wordmark mt-14 mb-4 uppercase">
          The vault layer — and only the vault layer
        </h2>
        <p className="mb-5">
          There are three layers to this market: the marketplaces where
          inference is bought and sold, the buyers who consume it, and the
          vault that pools capital, manages selling, and compounds. cache. is
          the vault layer. We sell our credit <em>through</em> neutral
          marketplaces — we never become one, and we never run a buyer-side
          router across them.
        </p>
        <p className="mb-5 text-muted">
          This is a deliberate line. A protocol that holds inventory{" "}
          <em>and</em> operates the market it sells into has asymmetric
          extraction power over its own users — and users feel that conflict
          before they can name it. The infrastructure that survives stays a
          pure layer. So cache. stays put: a customer of neutral markets, never
          their operator.
        </p>
        <p className="mb-5 text-subtle text-sm">
          Yields are not guaranteed. They reflect actual inference demand on
          the day, less operating costs. If demand falls, returns fall —
          we will not paper over that with emissions.
        </p>

        <h2 className="font-display text-2xl tracking-wordmark mt-14 mb-4 uppercase">
          What cache. might become
        </h2>
        <p className="mb-5">
          Compounding a single user&apos;s DIEM is the first step, not the
          destination.
        </p>
        <p className="mb-5">
          The longer-horizon idea is{" "}
          <strong className="font-medium">Protocol-Owned Inference</strong>: a
          protocol that quietly accumulates tokenised inference over years
          rather than scrambling for it under pressure. Other protocols spent
          a cycle buying their own liquidity. We&apos;re interested in
          applying the same instinct to a scarcer commodity.
        </p>
        <p className="mb-5">
          The mechanism is a flywheel — the{" "}
          <strong className="font-medium">Hudson Yards</strong> kind, where the
          revenue a development throws off pays for the infrastructure that
          makes the development more valuable, which throws off more revenue:
          the vault resells inference and earns; surplus beyond operating costs
          buys more DIEM; more DIEM means more daily credit to resell; which
          earns more. Each turn makes the next one larger — and none of it
          depends on a token price doing anything in particular.
        </p>
        <p className="mb-5">
          We don&apos;t know exactly what the end state looks like yet. We
          will design it in public, ship in increments, and not pretend the
          mechanism is fixed before it is.
        </p>

        <h2 className="font-display text-2xl tracking-wordmark mt-14 mb-4 uppercase">
          Phases
        </h2>

        {phases.map((phase, i) => (
          <div
            key={i}
            className="py-6 border-t border-border last:border-b last:border-b-border"
          >
            <div className="text-2xs text-muted uppercase tracking-label mb-2">
              {phase.name}
            </div>
            <div className="font-display text-xl tracking-wordmark uppercase mb-2">
              {phase.title}
            </div>
            <div className="text-muted text-sm leading-[1.6]">
              {phase.body}
            </div>
          </div>
        ))}

        <h2 className="font-display text-2xl tracking-wordmark mt-14 mb-4 uppercase">
          What this is not
        </h2>
        <ul className="pl-5 text-muted list-disc">
          <li className="mb-2">
            Not a token sale. There is no $CACHE today, and any future token
            is unannounced and unguaranteed.
          </li>
          <li className="mb-2">
            Not a yield farm. Returns reflect actual inference resold; if
            demand falls, returns fall. No emissions to mask that.
          </li>
          <li className="mb-2">
            Not investment advice or a financial product. Smart-contract
            risk, market risk and protocol risk are real.
          </li>
          <li className="mb-2">
            Not a substitute for self-custody. If you can fully use your own
            daily DIEM credit, you should — directly. cache. exists for the
            rest.
          </li>
        </ul>

        <h2 className="font-display text-2xl tracking-wordmark mt-14 mb-4 uppercase">
          What we owe you
        </h2>
        <ul className="pl-5 text-muted list-disc">
          <li className="mb-2">Open-source contracts, scripts, and UI.</li>
          <li className="mb-2">Independent audit before meaningful TVL.</li>
          <li className="mb-2">
            Plain-language risk disclosure next to every action.
          </li>
          <li className="mb-2">
            On-chain transparency on every operational move.
          </li>
        </ul>

        <p className="mt-10 mb-5 text-muted">
          If you can&apos;t read the contract, don&apos;t deposit.
        </p>
        <p className="mb-5 text-muted">
          If you want to deposit: withdrawals are batched daily and Venice
          imposes a 24-hour unstake cooldown. Expect 1&ndash;2 days from
          request to claim.
        </p>

        <hr className="border-0 border-t border-border my-16" />

        <div className="text-subtle text-sm leading-[1.6] italic">
          A cache for what comes next.
          <div className="mt-3 font-wordmark not-italic tracking-wordmark text-text text-xl">
            cache<span aria-hidden>.</span>
          </div>
        </div>
      </main>

      <Footer />
    </>
  );
}
