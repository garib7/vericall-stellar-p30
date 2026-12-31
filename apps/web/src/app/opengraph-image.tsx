import { ImageResponse } from "next/og";

export const runtime = "edge";
export const alt = "Orbit Escrow v2.3 — Post-Quantum SLA Escrow for AI Agents on Stellar Protocol 30";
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
          background: "linear-gradient(135deg, #07090d 0%, #0e1722 55%, #071018 100%)",
          color: "#e6edf5",
          fontFamily: "system-ui, -apple-system, sans-serif",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              padding: "10px 20px",
              borderRadius: "999px",
              border: "1px solid rgba(124,245,200,0.45)",
              background: "rgba(124,245,200,0.12)",
              color: "#7cf5c8",
              fontSize: "22px",
              fontWeight: 600,
            }}
          >
            Stellar Protocol 30 · CAP-0087 ML-DSA-44 · HTTP 402
          </div>
          <div style={{ display: "flex", fontSize: "22px", color: "#7cf5c8", fontWeight: 700 }}>v2.3 LIVE</div>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
          <div style={{ display: "flex", gap: "18px", fontSize: "76px", fontWeight: 800, letterSpacing: "-0.03em", lineHeight: 1.05 }}>
            <span>Orbit</span>
            <span style={{ color: "#7cf5c8" }}>Escrow</span>
          </div>
          <div style={{ display: "flex", fontSize: "30px", color: "#cbd5e1", lineHeight: 1.35, maxWidth: "980px" }}>
            Post-quantum, SLA-bonded pay-per-call escrow for AI agents. Fast &amp; valid APIs get paid — slow or wrong providers lose 2× bond to the protocol treasury.
          </div>
        </div>

        <div style={{ display: "flex", gap: "24px" }}>
          {[
            ["3.10% CPU", "Native ML-DSA-44 settle()"],
            ["0.00211 XLM", "Resource fee per verify"],
            ["2× Bond Slash", "Treasury + Claimable pull"],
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
                background: "rgba(14,18,24,0.88)",
                border: "1px solid rgba(143,160,181,0.28)",
              }}
            >
              <div style={{ display: "flex", fontSize: "28px", fontWeight: 700, color: "#7cf5c8" }}>{big}</div>
              <div style={{ display: "flex", fontSize: "18px", color: "#8fa0b5" }}>{sub}</div>
            </div>
          ))}
        </div>
      </div>
    ),
    size
  );
}
