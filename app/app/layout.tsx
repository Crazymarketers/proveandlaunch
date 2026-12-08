/**
 * Layout for `/app`. Permission checked on the server: `business.read_own`.
 */

import type { ReactNode } from "react";
import { BizShell } from "@/components/business/BizShell";
import { OwnerOnly } from "@/components/business/OwnerOnly";
import { shell } from "@/modules/business/overview";
import { initials } from "@/shared/format";
import { redirect } from "next/navigation";
import { can } from "@/modules/identity/permissions";
import { requireActor } from "@/shared/security/request-context";
import { asOwner, ownerPage } from "./owner";

export default async function BusinessLayout({ children }: { children: ReactNode }) {
  const actor = await ownerPage("business.settings");
  if (!actor) {
    // Salespeople work in the sales app; the owner pages stay owner-only.
    const me = await requireActor("business.read_own", { signIn: "/sign-in" });
    if (can(me, "sales.workspace", { tenantId: me.tenantId })) redirect("/sales");
    // The Marketing department works in the marketing workspace.
    if (can(me, "marketing.workspace", { tenantId: me.tenantId })) redirect("/marketing");
    // Research lives in the marketing app.
    if (can(me, "research.workspace", { tenantId: me.tenantId })) redirect("/marketing/research");
  }
  if (!actor) return <div className="pc bx" style={{ minHeight: "100vh", padding: "40px 16px", background: "#F8F7F4" }}><main id="main"><OwnerOnly /></main></div>;
  const s = await asOwner(actor, (q, t) => shell(q, t, actor.userId));
  return <BizShell business={s.business} me={s.me} initials={initials(s.me || s.business)} credits={s.credits}>{children}</BizShell>;
}
