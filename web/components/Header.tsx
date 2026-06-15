"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { ConnectButton } from "@rainbow-me/rainbowkit";

/// One header for every page. Wordmark left, the same nav + wallet pill on the
/// right. There are deliberately no per-page variants — every surface (vault,
/// analytics, inference, contracts, manifesto, architecture) renders this exact
/// chrome so navigation never shifts under the user. The wordmark is Bebas Neue
/// (so "cache." reads as small-caps); the trailing dot stays the text colour —
/// no brand colour is carried in the header, per the puttowork-alignment brief.

type NavItem = { href: string; label: string };

/// Canonical nav. "Analytics" points at /dashboard so the on-chain activity
/// view is reachable from every page.
const NAV: NavItem[] = [
  { href: "/", label: "Vault" },
  { href: "/dashboard", label: "Analytics" },
  { href: "/inference", label: "Inference" },
  { href: "/contracts", label: "Contracts" },
  { href: "/manifesto", label: "Manifesto" },
];

/// Active when the path is the link (exact for "/", prefix for the rest, so
/// nested routes still light their parent).
function isActive(pathname: string, href: string): boolean {
  return href === "/" ? pathname === "/" : pathname.startsWith(href);
}

function NavLinks({ pathname, className }: { pathname: string; className?: string }) {
  return (
    <nav className={className}>
      {NAV.map((item) => {
        const active = isActive(pathname, item.href);
        return (
          <Link
            key={item.href}
            href={item.href}
            aria-current={active ? "page" : undefined}
            className={
              active ? "text-text" : "text-muted hover:text-text transition-colors"
            }
          >
            {item.label}
          </Link>
        );
      })}
    </nav>
  );
}

export function Header() {
  const pathname = usePathname() ?? "/";

  return (
    <header className="border-b border-border">
      <div className="max-w-vault mx-auto px-6 md:px-10 py-5 flex items-center justify-between gap-4">
        <div className="font-wordmark text-2xl tracking-wordmark text-text leading-none shrink-0">
          <Link href="/" aria-label="cache home">
            cache<span aria-hidden>.</span>
          </Link>
        </div>

        <div className="flex items-center gap-6">
          <NavLinks
            pathname={pathname}
            className="hidden md:flex gap-6 text-xs uppercase tracking-label"
          />
          <ConnectButton
            accountStatus={{ smallScreen: "avatar", largeScreen: "address" }}
            chainStatus={{ smallScreen: "icon", largeScreen: "name" }}
            showBalance={false}
          />
        </div>
      </div>

      {/* Mobile nav: a second, horizontally-scrollable row so small screens keep
          the full navigation the desktop bar hides. */}
      <NavLinks
        pathname={pathname}
        className="md:hidden flex gap-6 overflow-x-auto whitespace-nowrap border-t border-border px-6 py-3 text-xs uppercase tracking-label"
      />
    </header>
  );
}
