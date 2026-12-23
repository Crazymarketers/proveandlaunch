/**
 * Page `/sms/bills`. Permission checked on the server: `sms.manage` and the owner role (others see the
 * permission-denied state, and the menu hides it from them too, but hiding is never the control; finding S-315).
 *
 * Airtime and bills (BetaSMS spec phase 5c, migration 0103): buy airtime, data bundles, electricity tokens and TV plans
 * with the business's credits, and see each purchase with its token. One primary action: buy. Loading and error states
 * come from the SMS layout.
 */

import type { Metadata } from "next";
import { myBillOrders, myBills, myFeaturesOff } from "@/products/messaging/messaging";
import { NoSms } from "../NoSms";
import { smsPage } from "../guard";
import { BillsView } from "./BillsView";

export const metadata: Metadata = { title: "Airtime and bills" };

const actor = (g: { actor: { role: string } }) => g.actor.role;

export default async function SmsBills() {
  const g = await smsPage();
  if (!g) return <NoSms />;
  if (actor(g) !== "owner") return <NoSms owner />;
  const [{ products, limits }, orders, off] = [await myBills(g.actor), await myBillOrders(g.actor), (await myFeaturesOff(g.actor)).includes("bills")];
  return <BillsView products={products} limits={limits} orders={orders} off={off} />;
}
