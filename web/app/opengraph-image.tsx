import { ImageResponse } from "next/og";

// Social share image (Open Graph + Twitter). Generated at build/edge time by
// next/og as a real 1200x630 PNG — what Twitter/Facebook/LinkedIn require
// (they don't render SVG OG images). Uses the next/og built-in font so the
// build stays hermetic (no Google-fonts fetch at build time).

export const alt = "cache. — Idle capital, active inference.";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

export default function OgImage() {
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "center",
          alignItems: "flex-start",
          backgroundColor: "#0A0A0B",
          padding: "100px",
        }}
      >
        <div style={{ display: "flex", alignItems: "baseline" }}>
          <div
            style={{
              fontSize: 200,
              fontWeight: 700,
              letterSpacing: "-4px",
              color: "#F5F5F4",
              lineHeight: 1,
            }}
          >
            cache
          </div>
          <div style={{ fontSize: 200, fontWeight: 700, color: "#F5B544", lineHeight: 1 }}>
            .
          </div>
        </div>
        <div
          style={{
            display: "flex",
            marginTop: 40,
            fontSize: 52,
            color: "#7A7A7A",
            letterSpacing: "-1px",
          }}
        >
          Idle capital, active inference.
        </div>
        <div
          style={{
            display: "flex",
            marginTop: 28,
            fontSize: 30,
            color: "#4A4A4A",
          }}
        >
          A DIEM vault on Base · cache.puttowork.co
        </div>
      </div>
    ),
    { ...size },
  );
}
