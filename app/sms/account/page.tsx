/**
 * Page `/sms/account`. Permission checked on the server: `sms.send` (via smsPage) and `business.settings` (the owner),
 * checked again in platform/identity/controls.ts and kyc.ts; anyone else sees the permission-denied state.
 *
 * Account (BetaSMS spec phase 3b, migration 0098): how long the team may sit idle before being signed out, and ID
 * checks: the business's level, what a higher level allows and needs, sending papers and following the review; and spending alerts (phase 4a, 0099).
 * Loading and error states come from the SMS layout's loading.tsx and error.tsx.
 */

import type { Metadata } from "next";
import { mySignOut } from "@/platform/identity/controls";
import { myKyc } from "@/platform/identity/kyc";
import { can } from "@/platform/identity/permissions";
import { NoSms } from "../NoSms";
import { smsPage } from "../guard";
import { SPACES } from "../departments";
import { AccountView } from "./AccountView";
import { AlertsPanel } from "./AlertsPanel";
import { ownerAlerts } from "@/products/messaging/messaging";

export const metadata: Metadata = { title: "Account" };

export default async function SmsAccount() {
  const g = await smsPage();
  if (!g) return <NoSms />;
  if (!can(g.actor, "business.settings", { tenantId: g.actor.tenantId })) return <NoSms owner />;
  const [signOut, kyc, alerts] = [await mySignOut(g.actor), await myKyc(g.actor), await ownerAlerts(g.actor)];
  return <AccountView signOut={signOut} kyc={kyc} space={SPACES[g.department].name} alerts={<AlertsPanel a={alerts} />} />;
}
