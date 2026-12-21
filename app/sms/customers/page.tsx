/**
 * Page `/sms/customers`. Permission checked on the server: `sms.send` (via smsPage) and `billing.manage` (the owner),
 * checked again in modules/messaging/resellers.ts; anyone else sees the permission-denied state.
 *
 * A reseller's customers (BetaSMS spec phase 3): the sign-up link that brings customers in, each customer's credits
 * and use, moving units to them or taking back units given (with an authenticator code), credits given on credit and
 * money received for them, and whether customers may also top up on their own. A business that isn't a reseller sees
 * how to become one.
 */

import type { Metadata } from "next";
import { resellerPage } from "@/modules/messaging";
import { NoSms } from "../NoSms";
import { smsPage } from "../guard";
import { SPACES } from "../departments";
import { CustomersView } from "./CustomersView";

export const metadata: Metadata = { title: "Customers" };

export default async function SmsCustomers() {
  const g = await smsPage();
  if (!g) return <NoSms />;
  if (!g.canTopUp) return <NoSms owner />;
  return <CustomersView p={await resellerPage(g.actor)} space={SPACES[g.department].name} />;
}
