/**
 * Page `/console/staff`. Permission checked on the server: `platform.console` to open it; the sign-out section needs
 * `business.manage_all` and the staff roles section `platform.staff.manage` (full admins only), each checked again in
 * platform/identity/controls.ts. A section the person can't use shows the permission-denied state.
 *
 * Staff & sign-out (BetaSMS spec phase 3b, migration 0098): how long people may sit idle before they are signed out
 * (businesses, staff, and the longest an owner may choose), and staff roles with their console permissions and level.
 * Loading and error states come from the console's loading.tsx and error.tsx.
 */

import type { Metadata } from "next";
import { requireActor } from "@/shared/security/request-context";
import { can } from "@/platform/identity/permissions";
import { sessionSettings, staffRoles } from "@/platform/identity/controls";
import { StaffView } from "./StaffView";

export const metadata: Metadata = { title: "Staff & sign-out" };

export default async function ConsoleStaff() {
  const actor = await requireActor("platform.console");
  const settings = can(actor, "business.manage_all") ? await sessionSettings(actor) : null;
  const staff = can(actor, "platform.staff.manage") ? await staffRoles(actor) : null;
  return <StaffView settings={settings} staff={staff} />;
}
