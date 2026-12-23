/**
 * Page `/sms/ussd`. Permission checked on the server: `sms.manage` (the owner and marketing leads; others see the
 * permission-denied state, and the menu hides it from them too, but hiding is never the control).
 *
 * USSD menus (BetaSMS spec phase 5d, migration 0104): write a menu, try it on a pretend phone, ask for a code, switch
 * it on, and read what callers typed (`?menu=<id>`). One primary action: make a menu. Loading and error states come
 * from the SMS layout.
 */

import type { Metadata } from "next";
import { myFeaturesOff, myUssd, ussdSessions } from "@/products/messaging/messaging";
import { NoSms } from "../NoSms";
import { smsPage } from "../guard";
import { UssdView } from "./UssdView";

export const metadata: Metadata = { title: "USSD menus" };

export default async function SmsUssd({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const g = await smsPage();
  if (!g) return <NoSms />;
  if (!g.manage) return <NoSms managers />;
  const sp = await searchParams;
  const { menus, priceUcr } = await myUssd(g.actor);
  const open = typeof sp.menu === "string" ? menus.find((m) => m.id === sp.menu) ?? null : null;
  const sessions = open ? await ussdSessions(g.actor, open.id) : [];
  const off = (await myFeaturesOff(g.actor)).includes("ussd");
  return <UssdView menus={menus} priceUcr={priceUcr} off={off} open={open ? { id: open.id, name: open.name, sessions } : null} />;
}
