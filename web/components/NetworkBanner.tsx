"use client";

import { useAccount, useSwitchChain } from "wagmi";
import { base } from "wagmi/chains";

/// Shown above the header when the connected wallet is on a chain other than
/// Base. Non-dismissable on purpose — every contract call would fail otherwise.
/// Visual treatment is plain white-on-black with a hairline border; the
/// "Wrong network" label is enough signal without borrowing a brand colour.
export function NetworkBanner() {
  const { isConnected, chainId } = useAccount();
  const { switchChain, isPending } = useSwitchChain();

  if (!isConnected || chainId === undefined || chainId === base.id) return null;

  return (
    <div role="alert" className="border-b border-border bg-bg">
      <div className="max-w-vault mx-auto px-6 md:px-10 py-3 flex items-center justify-between gap-4">
        <div className="flex items-center gap-3 text-sm">
          <span className="text-2xs uppercase tracking-label text-text">
            Wrong network
          </span>
          <span className="text-muted">cache. only works on Base.</span>
        </div>
        <button
          onClick={() => switchChain({ chainId: base.id })}
          disabled={isPending}
          className="text-2xs uppercase tracking-label px-3 py-2 rounded-chip border border-text text-text hover:bg-text hover:text-bg cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
        >
          {isPending ? "Switching…" : "Switch to Base"}
        </button>
      </div>
    </div>
  );
}
