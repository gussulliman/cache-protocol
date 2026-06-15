import type { Metadata } from "next";
import { Header } from "@/components/Header";
import { Footer } from "@/components/Footer";
import { InferenceClient } from "./InferenceClient";

/// /inference — depositor dapp for the HYBRID mode (Sprint 7).
///
/// Server component: it owns the static chrome (header / footer / metadata) and
/// hands every wallet interaction off to `InferenceClient`, which runs the
/// connect → SIWE → key → dashboard state machine entirely client-side.

export const metadata: Metadata = {
  title: "Inference — cache.",
  description:
    "Free inference up to your vDIEM share. One signature issues a bearer API key you can use from any OpenAI-compatible client — quota follows your balance at each UTC-midnight snapshot.",
};

export default function InferencePage() {
  return (
    <>
      <Header />
      <main className="max-w-vault mx-auto px-6 md:px-10 py-10 md:py-16">
        <InferenceClient />
      </main>
      <Footer />
    </>
  );
}
