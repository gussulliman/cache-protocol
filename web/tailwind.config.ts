import type { Config } from "tailwindcss";

/// Puttowork-aligned tokens.
///
/// Design language: pure-black surface, white text, opacity-based muted text,
/// hairline borders. No panels, no gradients. Display type is Bebas Neue
/// (sparingly, for big numbers / headings / CTA labels). Body type is
/// Space Grotesk. The `mono` family is kept only for addresses / tx hashes
/// (where character alignment matters) — every other "number-as-data"
/// surface uses Bebas Neue or Space Grotesk with tabular-nums.
const config: Config = {
  content: [
    "./app/**/*.{js,ts,jsx,tsx,mdx}",
    "./components/**/*.{js,ts,jsx,tsx,mdx}",
  ],
  theme: {
    extend: {
      colors: {
        bg: "#000000",
        text: "#FFFFFF",
        // semantic white-with-opacity tones — keep this list short
        muted: "rgba(255,255,255,0.6)",
        subtle: "rgba(255,255,255,0.4)",
        faint: "rgba(255,255,255,0.2)",
        // hairline borders. `border-hover` is the brighter rgba(255,255,255,0.4)
        // from the brief, used for hover/focus only.
        border: "rgba(255,255,255,0.1)",
        "border-hover": "rgba(255,255,255,0.4)",
        // Functional accents only — used for protocol-state / risk affordances,
        // never decoratively. `danger` for tx-failed / wrong-network style;
        // `positive` for credited / inflow lines if we want them.
        danger: "#FF7A75",
        positive: "#7AD49C",
      },
      fontFamily: {
        // Body / UI. Space Grotesk via next/font/google (--font-grotesk).
        sans: ["var(--font-grotesk)", "-apple-system", "BlinkMacSystemFont", "system-ui", "sans-serif"],
        // Display / logo / big numbers / CTA. Bebas Neue.
        display: ["var(--font-bebas)", "Impact", "Haettenschweiler", "sans-serif"],
        // Wordmark alias — same as display, kept as a separate name so the
        // Header's `font-wordmark` class still resolves if anyone reaches for it.
        wordmark: ["var(--font-bebas)", "Impact", "Haettenschweiler", "sans-serif"],
        // True mono only for addresses / tx hashes. NOT used for stat numbers.
        mono: ["ui-monospace", "Menlo", "Consolas", "monospace"],
      },
      fontSize: {
        "2xs": "11px",
        xs: "12px",
        sm: "13px",
        base: "15px",
        md: "16px",
        lg: "18px",
        xl: "22px",
        "2xl": "28px",
        "3xl": "36px",
        "4xl": "48px",
        "5xl": "64px",
      },
      letterSpacing: {
        // Bebas Neue benefits from a touch of positive tracking at small sizes.
        wordmark: "0.04em",
        label: "0.08em",
      },
      maxWidth: {
        // Brief: ~900px. Manifesto stays slightly narrower for reading comfort.
        vault: "900px",
        manifesto: "680px",
      },
      borderRadius: {
        none: "0",
        sm: "2px",
        DEFAULT: "4px",
        card: "0",       // sections are border-only, no rounded corners
        input: "2px",
        chip: "2px",
      },
      spacing: {
        "1": "4px",
        "2": "8px",
        "3": "12px",
        "4": "16px",
        "5": "20px",
        "6": "24px",
        "8": "32px",
        "10": "40px",
        "12": "48px",
        "14": "56px",
        "16": "64px",
        "20": "80px",
        "24": "96px",
      },
    },
  },
  plugins: [],
};

export default config;
