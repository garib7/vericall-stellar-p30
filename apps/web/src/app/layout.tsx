import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  metadataBase: new URL("https://orbit-escrow-stellar.vercel.app"),
  title: "Orbit Escrow v2.2 — Post-Quantum SLA Escrow for AI Agents on Stellar",
  description:
    "AI agents pay per API call via HTTP 402 & Soroban. Post-quantum ML-DSA-44 (CAP-0087) attestations are verified natively on Stellar Protocol 30 — bad providers lose 2× bond.",
  openGraph: {
    title: "Orbit Escrow v2.2 — Post-Quantum SLA Escrow for AI Agents",
    description:
      "Real Stellar Protocol 30 escrow with ML-DSA-44 native verification, 2× SLA bond slashing, sponsor-isolated anti-Sybil free trials, HTTP 402 gateway, SDK & MCP server.",
    url: "https://orbit-escrow-stellar.vercel.app",
    siteName: "Orbit Escrow",
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    title: "Orbit Escrow v2.2 — Stellar Protocol 30",
    description:
      "Pay-per-call AI agent escrow verified natively on-chain with NIST FIPS 204 ML-DSA-44 (CAP-0087).",
  },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
