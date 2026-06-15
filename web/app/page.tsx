import { Header } from "@/components/Header";
import { Footer } from "@/components/Footer";
import { Section } from "@/components/ui/Card";
import { ActionPanel } from "@/components/ActionPanel";
import { VaultStats } from "@/components/VaultStats";
import { WithdrawalQueue } from "@/components/WithdrawalQueue";
import { HarvestHistory } from "@/components/HarvestHistory";

/// Puttowork-aligned single-column layout. Sections are vertical strips
/// separated by hairline top borders. No panels, no side columns — a quiet
/// operating console rather than a DeFi dashboard.
export default function VaultPage() {
  return (
    <>
      <Header />

      <main className="max-w-vault mx-auto px-6 md:px-10 py-10 md:py-14">
        <Section divider={false}>
          <VaultStats />
        </Section>

        <Section>
          <ActionPanel />
        </Section>

        {/* WithdrawalQueue owns its own <Section> so it can disappear cleanly
            when the user has no pending batches (otherwise we'd render an
            orphan hairline between Action and Harvest). */}
        <WithdrawalQueue />

        <Section>
          <HarvestHistory />
        </Section>
      </main>

      <Footer />
    </>
  );
}
