/**
 * Layout for `/marketing`. Permission checked on the server: `marketing.workspace` (via marketingPage; others see the restricted state).
 */

import type { ReactNode } from "react";
import Link from "next/link";
import { MarketingShell } from "@/components/marketing/MarketingShell";
import { shell } from "@/modules/business/overview";
import * as M from "@/modules/marketing";
import { can, notEntitled, roleLabel } from "@/modules/identity/permissions";
import { withTenant } from "@/shared/db/tenant";
import { initials } from "@/shared/format";
import { MARKETING_NAV } from "./nav";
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
  // The SMS link also needs the business's SMS add-on: a role that may send texts still gets no link to an area its
  // business hasn't turned on.
  const items = MARKETING_NAV.filter((n) => can(actor, n.perm, { tenantId: actor.tenantId }) && !notEntitled(actor, n.perm))
    .map(({ key, label, href, icon, group }) => ({ key, label, href, icon, group }));
  return (
    <MarketingShell business={s.business} me={s.me} initials={initials(s.me || s.business)} roleLabel={roleLabel(actor.role)} isOwner={actor.role === "owner"}
      items={items} waiting={waiting?.ok ? waiting.data : 0} budget={budget?.ok ? { limit: budget.data.limit, left: budget.data.left } : undefined} readOnly={s.readOnly} brand={s.brand}>
      {children}
    </MarketingShell>
  );
}
