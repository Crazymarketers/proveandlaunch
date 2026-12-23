/**
 * Page `/console/sms/wallet`. Permission checked on the server: `business.manage_all` (and `platform.sms.manage` for
 * the SMS tab counts).
 *
 * Wallet & promos (BetaSMS spec phase 2): console credits waiting for a second person (maker-checker; nobody approves
 * their own), promo codes, top-up limits, the referral share, and every business's recent top-ups. Loading and error
 * states come from the SMS gateway layout's loading.tsx and the console's error boundary.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { walletConsole } from "@/platform/billing/wallet";
import { smsTabCounts } from "@/products/messaging/messaging";
import { SmsTabs } from "../SmsTabs";
import { WalletConsoleView } from "./WalletConsoleView";

export const metadata: Metadata = { title: "Wallet & promos" };

export default async function ConsoleWallet() {
  const actor = await requireActor("business.manage_all");
  const [w, counts] = [await walletConsole(actor), await smsTabCounts(actor)];
  return <WalletConsoleView w={w}
    tabs={<SmsTabs on="wallet" counts={{ partners: counts.partners, routes: counts.routes, senders: counts.senderRequests, wallet: w.pending.length }} />} />;
}
