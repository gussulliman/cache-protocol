import Link from "next/link";

/// Hairline-top footer. Quiet by design — the "built with ♥ by STU" line is
/// the only puttowork-branded element on the page and stays muted.
export function Footer() {
  return (
    <footer className="border-t border-border mt-20">
      <div className="max-w-vault mx-auto px-6 md:px-10 py-8 flex flex-col md:flex-row md:items-center md:justify-between gap-3 text-xs">
        <div className="flex flex-wrap gap-x-5 gap-y-2 text-muted uppercase tracking-label">
          <Link href="/" className="hover:text-text transition-colors">
            Vault
          </Link>
          <Link href="/dashboard" className="hover:text-text transition-colors">
            Analytics
          </Link>
          <Link href="/inference" className="hover:text-text transition-colors">
            Inference
          </Link>
          <Link href="/contracts" className="hover:text-text transition-colors">
            Contracts
          </Link>
          <Link href="/manifesto" className="hover:text-text transition-colors">
            Manifesto
          </Link>
          {/* GitHub link intentionally omitted: the repo is still private, so a
              public link 404s. Restore this <a> once Angus makes the repo
              public pre-hackathon (href="https://github.com/gussulliman/cache"). */}
        </div>
        <div className="text-subtle">
          built with <span aria-hidden>♥</span><span className="sr-only">love</span> by STU
        </div>
      </div>
    </footer>
  );
}
