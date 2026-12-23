/**
 * Page `/sms/allowances`. Permission checked on the server: `sms.allocate` (the owner; others see the
 * permission-denied state).
 *
 * The owner gives each staff member an SMS allowance (owner, 20 Dec 2026: "SMS allocation to any staff"): a monthly
 * amount, a one-off amount, no limit, or none. The page shows what each person has spent, what their running
 * campaigns still hold back, and what is left. The business balance stays the real limit.
 */

import type { Metadata } from "next";
import { listAllowances, smsOverview } from "@/products/messaging/messaging";
import { roleLabel } from "@/platform/identity/permissions";
import { NoSms } from "../NoSms";
import { smsPage } from "../guard";
import { departmentOf, DEPARTMENT_WORDS } from "../departments";
import { AllowancesView } from "./AllowancesView";

export const metadata: Metadata = { title: "SMS allowances" };

export default async function SmsAllowances() {
  const g = await smsPage();
  if (!g) return <NoSms />;
  if (!g.allocate) return <NoSms owner />;
  const [rows, o] = [await listAllowances(g.actor), await smsOverview(g.actor)];
  const staff = rows.filter((r) => r.kind !== "owner").map((r) => ({ ...r, roleName: roleLabel(r.role as never),
    department: DEPARTMENT_WORDS[departmentOf(r.role) ?? "owner"], since: r.since ? new Date(r.since).toISOString() : null, updatedAt: r.updatedAt ? new Date(r.updatedAt).toISOString() : null }));
  return <AllowancesView rows={staff} balanceUcr={o.balanceUcr} />;
}
