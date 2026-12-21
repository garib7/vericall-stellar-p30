import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Orbit Escrow — post-quantum SLA escrow for AI agents on Stellar",
  description:
    "Agents pay per API call. A post-quantum (ML-DSA-44) verifier signs the outcome, Stellar Protocol 30 checks it on-chain, and bad providers lose their bond.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
