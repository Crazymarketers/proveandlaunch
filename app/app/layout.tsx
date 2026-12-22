/**
 * Layout for `/app`. Permission checked on the server: `business.read_own`. The owner's menu follows the business's
 * products (a Run-only business sees Today, Results, Agents, Approvals, Specialist, Settings and Billing).
 */

import type { ReactNode } from "react";
import { businessMenu } from "@/components/menu/business-menu";
import { BizShell } from "@/components/business/BizShell";
import { NoServices, OwnerOnly } from "@/components/business/OwnerOnly";
import { shell } from "@/modules/business/overview";
import { initials } from "@/shared/format";
import { redirect } from "next/navigation";
import { can } from "@/modules/identity/permissions";
import { requireActor } from "@/shared/security/request-context";
import { asOwner, ownerPage } from "./owner";
import { NO_PRODUCTS, ownerHome } from "@/modules/identity/entitlements";

export default async function BusinessLayout({ children }: { children: ReactNode }) {
  const actor = await ownerPage("business.settings");
  // Someone the owner limited (Team → person → Services) who has nothing left to open is told so, not "owner only".
  let limited = false;
  if (!actor) {
    // Salespeople work in the sales app; the owner pages stay owner-only.
    const me = await requireActor("business.read_own", { signIn: "/sign-in" });
    if (can(me, "sales.workspace", { tenantId: me.tenantId })) redirect("/sales");
    // The Marketing department works in the marketing workspace.
    if (can(me, "marketing.workspace", { tenantId: me.tenantId })) redirect("/marketing");
    // Research lives in the marketing app.
    if (can(me, "research.workspace", { tenantId: me.tenantId })) redirect("/marketing/research");
    // A marketing team at a business with SMS but no Prove works in the SMS area.
    if (can(me, "sms.send", { tenantId: me.tenantId })) redirect("/sms");
    limited = !!me.services;
  }
  if (!actor && limited) return <div className="pc bx" style={{ minHeight: "100vh", padding: "40px 16px", background: "#F8F7F4" }}><main id="main"><NoServices /></main></div>;
  if (!actor) return <div className="pc bx" style={{ minHeight: "100vh", padding: "40px 16px", background: "#F8F7F4" }}><main id="main"><OwnerOnly /></main></div>;
  const s = await asOwner(actor, (q, t) => shell(q, t, actor.userId));
  // The menu lists only sections of products the business has (the server refuses the others anyway).
  const products = actor.products ?? NO_PRODUCTS;
  return <BizShell business={s.business} me={s.me} initials={initials(s.me || s.business)} credits={s.credits} nav={businessMenu({ ...actor, products }, { branded: !!s.brand })} home={ownerHome(products)} brand={s.brand}>{children}</BizShell>;
}
