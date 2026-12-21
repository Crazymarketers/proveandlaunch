/**
 * Root layout for every page: fonts and global styles. Renders per request so the CSP nonce reaches Next.js scripts.
 */

import type { Metadata, Viewport } from "next";
import { connection } from "next/server";
import { Anton, Inter, JetBrains_Mono } from "next/font/google";
import "./globals.css";
import { NewVersionReload } from "@/components/ui/NewVersionReload";

const anton = Anton({ weight: "400", subsets: ["latin"], variable: "--f-anton", display: "swap" });
const inter = Inter({ weight: ["400", "500", "600", "700", "800"], subsets: ["latin"], variable: "--f-inter", display: "swap" });
const jbm = JetBrains_Mono({ weight: ["400", "500", "600", "700"], subsets: ["latin"], variable: "--f-jbm", display: "swap" });

export const metadata: Metadata = {
  title: { default: "Prove and Launch", template: "%s · Prove and Launch" },
  description: "Prove and Launch sales platform",
  robots: { index: false, follow: false },
  // Installable app (BetaSMS spec phase 4b): app/manifest.ts, plus the icon iPhones use on the home screen.
  appleWebApp: { capable: true, title: "Prove & Launch", statusBarStyle: "black" },
  icons: { apple: "/icons/apple-touch-icon.png" },
};

/** The phone's address bar and status bar take the ink of the header. */
export const viewport: Viewport = { themeColor: "#111111" };

/** Every page renders per request so the CSP nonce reaches Next.js scripts (an internal app; nothing to cache). */
export default async function RootLayout({ children }: LayoutProps<"/">) {
  await connection();
  return (
    <html lang="en" className={`${anton.variable} ${inter.variable} ${jbm.variable}`}>
      <body>{children}<NewVersionReload /></body>
    </html>
  );
}
