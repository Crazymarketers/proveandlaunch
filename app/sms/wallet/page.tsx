/**
 * Page `/sms/wallet`. Permission checked on the server: `sms.send` to see the balance (via smsPage); topping up, the
 * top-ups, the referral code and the history need `billing.manage` (the owner), checked again in products/messaging/messaging.
 *
 * The wallet (BetaSMS spec phase 2): the balance in credits and in money, top-ups in local money on a payment
 * partner's own page (we never see a card or PIN), promo codes, the business's referral code and the wallet history
 * with a download. A partner sends the person back here with `?topup=<reference>`; the page then asks the partner how
 * the payment ended and adds the credits once.
 */

import type { Metadata } from "next";
import { confirmSmsTopup, smsWallet } from "@/products/messaging/messaging";
import { NoSms } from "../NoSms";
import { smsPage } from "../guard";
import { SPACES } from "../departments";
import { WalletView } from "./WalletView";

export const metadata: Metadata = { title: "Wallet" };

export default async function SmsWalletPage({ searchParams }: { searchParams: Promise<{ topup?: string; before?: string }> }) {
  const g = await smsPage();
  if (!g) return <NoSms />;
  const sp = await searchParams;
  // Coming back from the payment page: settle it before reading the balance, so the new credits show at once.
  const back = g.canTopUp && sp.topup ? await confirmSmsTopup(g.actor, sp.topup) : null;
  const before = sp.before && /^\d{1,19}$/.test(sp.before) ? sp.before : null;
  const w = await smsWallet(g.actor, before);
  return <WalletView w={w} back={back ? (back.ok ? { ok: true, text: back.message, status: back.data.status } : { ok: false, text: back.error }) : null}
    space={SPACES[g.department].name} paged={!!before} />;
}
