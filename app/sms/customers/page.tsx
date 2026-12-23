/**
 * Page `/sms/customers`. Permission checked on the server: `sms.send` (via smsPage) and `billing.manage` (the owner),
 * checked again in products/messaging/messaging/resellers.ts; anyone else sees the permission-denied state.
 *
 * A reseller's customers (BetaSMS spec phase 3): the sign-up link that brings customers in, each customer's credits
 * and use, moving units to them or taking back units given (with an authenticator code), credits given on credit and
 * money received for them, and whether customers may also top up on their own. Since 0121 also each customer's price
 * per country and network (a markup on the reseller's own price, which it earns), its earnings, and how customers
 * reach it. A business that isn't a reseller sees how to become one.
 */

import type { Metadata } from "next";
import { resellerPage, resellerPricing } from "@/products/messaging/messaging";
import { NoSms } from "../NoSms";
import { smsPage } from "../guard";
import { SPACES } from "../departments";
import { CustomersView } from "./CustomersView";

export const metadata: Metadata = { title: "Customers" };

export default async function SmsCustomers() {
  const g = await smsPage();
  if (!g) return <NoSms />;
  if (!g.canTopUp) return <NoSms owner />;
  const [p, pricing] = await Promise.all([resellerPage(g.actor), resellerPricing(g.actor)]);
  return <CustomersView p={p} pricing={pricing} space={SPACES[g.department].name} />;
}
