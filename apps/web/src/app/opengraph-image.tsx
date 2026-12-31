import { ImageResponse } from "next/og";

export const runtime = "edge";
export const alt = "Orbit Escrow v2.2 — Post-Quantum SLA Escrow for AI Agents on Stellar Protocol 30";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

export default function OpenGraphImage() {
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          padding: "56px 64px",
          background: "linear-gradient(135deg, #0b1117 0%, #0f1d2e 55%, #0a1622 100%)",
          color: "#f8fafc",
          fontFamily: "system-ui, -apple-system, sans-serif",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "12px",
              padding: "10px 20px",
              borderRadius: "999px",
              border: "1px solid rgba(56,189,248,0.45)",
              background: "rgba(56,189,248,0.12)",
              color: "#38bdf8",
              fontSize: "22px",
              fontWeight: 600,
            }}
          >
            Stellar Protocol 30 · CAP-0087 ML-DSA-44 · HTTP 402
          </div>
          <div style={{ fontSize: "22px", color: "#22c55e", fontWeight: 700 }}>v2.2 LIVE</div>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
          <div style={{ fontSize: "76px", fontWeight: 800, letterSpacing: "-0.03em", lineHeight: 1.05 }}>
            Orbit <span style={{ color: "#38bdf8" }}>Escrow</span>
          </div>
          <div style={{ fontSize: "32px", color: "#cbd5e1", lineHeight: 1.35, maxWidth: "980px" }}>
            Post-quantum, SLA-bonded pay-per-call escrow for AI agents. Fast &amp; valid APIs get paid — slow or wrong providers lose 2× bond on-chain.
          </div>
        </div>

        <div style={{ display: "flex", gap: "24px" }}>
          {[
            ["2.96% CPU", "Native ML-DSA-44 settle()"],
            ["0.002 XLM", "Resource fee per verify"],
            ["2× Bond Slash", "Automatic SLA enforcement"],
            ["HTTP 402 + MCP", "Zero-dep SDK & 6 tools"],
          ].map(([big, sub]) => (
            <div
              key={big}
              style={{
                flex: 1,
                display: "flex",
                flexDirection: "column",
                gap: "6px",
                padding: "18px 20px",
                borderRadius: "14px",
                background: "rgba(15,23,42,0.8)",
                border: "1px solid rgba(148,163,184,0.22)",
              }}
            >
              <div style={{ fontSize: "28px", fontWeight: 700, color: "#38bdf8" }}>{big}</div>
              <div style={{ fontSize: "18px", color: "#94a3b8" }}>{sub}</div>
            </div>
          ))}
        </div>
      </div>
    ),
    size
  );
}
