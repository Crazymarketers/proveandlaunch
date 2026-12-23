/**
 * Layout for `/marketing`. Permission checked on the server: `marketing.workspace` (via marketingPage; others see the restricted state).
 */

import type { ReactNode } from "react";
import Link from "next/link";
import { PartsProvider } from "@/components/parts/PartLink";
import { businessMenu } from "@/components/menu/business-menu";
import { MarketingShell } from "@/components/marketing/MarketingShell";
import { shell } from "@/platform/business/overview";
import * as M from "@/products/launch/marketing";
import { can, roleLabel } from "@/platform/identity/permissions";
import { withTenant } from "@/shared/db/tenant";
import { initials } from "@/shared/format";
import { workspacePage } from "./page-guard";
import "@/styles/sales.css";

export default async function MarketingLayout({ children }: { children: ReactNode }) {
  const actor = await workspacePage();
  if (!actor) {
    return (
      <div className="pc bx" style={{ minHeight: "100vh", padding: "40px 16px", background: "#F8F7F4" }}>
        <main id="main" className="panel empty" style={{ margin: "40px auto", maxWidth: 520 }}>
          <span className="eyebrow">Restricted</span>
          <h1 className="h1">Only marketing, research and the owner can open this workspace</h1>
          <span className="small">Your role doesn’t include research or campaigns. Approved playbooks reach you in the sales app.</span>
          <Link className="btn lime" href="/">Back to your workspace</Link>
        </main>
      </div>
    );
  }
  const s = await withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "owner" }, (q) => shell(q, actor.tenantId!, actor.userId));
  // Research people work here without the marketing permissions, and both reads refuse them by throwing. Asking first
  // keeps the whole workspace from failing for them (finding F-033).
  const own = { tenantId: actor.tenantId };
  const [waiting, budget] = await Promise.all([
    can(actor, "marketing.workspace", own) ? M.inboxCount(actor) : null,
    can(actor, "marketing.budget.read", own) ? M.budget(actor) : null,
  ]);
  return (
    <MarketingShell business={s.business} me={s.me} initials={initials(s.me || s.business)} roleLabel={roleLabel(actor.role)} isOwner={actor.role === "owner"}
      nav={businessMenu(actor, { waiting: waiting?.ok ? waiting.data : 0, branded: !!s.brand })} budget={budget?.ok ? { limit: budget.data.limit, left: budget.data.left } : undefined} readOnly={s.readOnly} brand={s.brand}>
      <PartsProvider off={actor.partsOff}>{children}</PartsProvider>
    </MarketingShell>
  );
}
