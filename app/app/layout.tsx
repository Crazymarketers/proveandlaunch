/**
 * Layout for `/app`. Permission checked on the server: `business.read_own`. The owner's menu follows the business's
 * products (a Run-only business sees Today, Results, Agents, Approvals, Specialist, Settings and Billing).
 */

import type { ReactNode } from "react";
import { PartsProvider } from "@/components/parts/PartLink";
import { businessMenu } from "@/components/menu/business-menu";
import { BizShell } from "@/components/business/BizShell";
import { NoServices, OwnerOnly } from "@/components/business/OwnerOnly";
import { shell } from "@/platform/business/overview";
import { initials } from "@/shared/format";
import { redirect } from "next/navigation";
import { inEachJob } from "@/platform/identity/jobs";
import { can, type Permission } from "@/platform/identity/permissions";
import { requireActor } from "@/shared/security/request-context";
import { asOwner, ownerPage } from "./owner";
import { partOn } from "@/platform/identity/parts";
import { NO_PRODUCTS, ownerHome } from "@/platform/identity/entitlements";

export default async function BusinessLayout({ children }: { children: ReactNode }) {
  const actor = await ownerPage("business.settings");
  // Someone the owner limited (Team → person → Services) who has nothing left to open is told so, not "owner only".
  let limited = false;
  if (!actor) {
    // Salespeople work in the sales app; the owner pages stay owner-only.
    const me = await requireActor("business.read_own", { signIn: "/sign-in" });
    // Any of their jobs counts: a front desk person who also sells goes to the sales app.
    const may = (p: Permission) => inEachJob(me).some((a) => can(a, p, { tenantId: a.tenantId }));
    if (may("sales.workspace")) redirect("/sales");
    // The Marketing department works in the marketing workspace.
    if (may("marketing.workspace")) redirect("/marketing");
    // Research lives in the marketing app.
    if (may("research.workspace")) redirect("/marketing/research");
    // A marketing team at a business with SMS but no Prove works in the SMS area.
    if (may("sms.send")) redirect("/sms");
    // (What is only marked Soon for everyone doesn't count as limited.)
    limited = !!me.services || !!me.partsOff?.some((k) => !me.partsSoon?.includes(k));
  }
  if (!actor && limited) return <div className="pc bx" style={{ minHeight: "100vh", padding: "40px 16px", background: "#F8F7F4" }}><main id="main"><NoServices /></main></div>;
  if (!actor) return <div className="pc bx" style={{ minHeight: "100vh", padding: "40px 16px", background: "#F8F7F4" }}><main id="main"><OwnerOnly /></main></div>;
  const s = await asOwner(actor, (q, t) => shell(q, t, actor.userId));
  // The menu lists only sections of products the business has (the server refuses the others anyway).
  const products = actor.products ?? NO_PRODUCTS;
  return <BizShell business={s.business} me={s.me} initials={initials(s.me || s.business)} credits={s.credits} nav={businessMenu({ ...actor, products }, { branded: !!s.brand })} home={ownerHome(products, partOn(actor.partsOff, "run"))} brand={s.brand}><PartsProvider off={actor.partsOff}>{children}</PartsProvider></BizShell>;
}
