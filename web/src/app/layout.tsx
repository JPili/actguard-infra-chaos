import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "ActGuard Chaos & W3C Trace Console",
  description:
    "Deterministic exogenous chaos runner, explicit 202 warm-up state machine, VeriLedger SHA-256 chain verifier, and W3C OTel Trace Waterfall console.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
