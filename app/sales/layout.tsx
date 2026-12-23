/**
 * Layout for `/sales`. Permission checked on the server: `sales.workspace` (via salesPage; others see the restricted state).
 */

import type { ReactNode } from "react";
import Link from "next/link";
import { PartsProvider } from "@/components/parts/PartLink";
import { businessMenu } from "@/components/menu/business-menu";
import { SalesShell } from "@/components/sales/SalesShell";
import { shell } from "@/platform/business/overview";
import { roleLabel } from "@/platform/identity/permissions";
import * as S from "@/products/launch/sales";
import { withTenant } from "@/shared/db/tenant";
import { initials } from "@/shared/format";
import { salesPage } from "./page-guard";
import "@/styles/sales.css";

export default async function SalesLayout({ children }: { children: ReactNode }) {
  const actor = await salesPage();
  if (!actor) {
    return (
      <div className="pc bx" style={{ minHeight: "100vh", padding: "40px 16px", background: "#F8F7F4" }}>
        <main id="main" className="panel empty" style={{ margin: "40px auto", maxWidth: 520 }}>
          <span className="eyebrow">Restricted</span>
          <h1 className="h1">Only salespeople and the owner can open the sales app</h1>
          <span className="small">Your role doesn’t include selling. Ask the owner if you need something from here.</span>
          {/* The site root knows each role's own home; /app is the owner's and would refuse them again. */}
          <Link className="btn lime" href="/">Back to your workspace</Link>
        </main>
      </div>
    );
  }
  const s = await withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "sales" }, (q) => shell(q, actor.tenantId!, actor.userId));
  // New matches from saved searches: a count on "Find prospects" in the menu.
  const unread = await S.unreadNotifications(actor);
  const newMatches = unread.ok ? unread.data.reduce((n, x) => n + x.count, 0) : 0;
  return (
    <SalesShell business={s.business} me={s.me} initials={initials(s.me || s.business)} role={actor.role === "owner" ? "owner" : "sales"} roleLabel={roleLabel(actor.role)} nav={businessMenu(actor, { newMatches, branded: !!s.brand })} readOnly={s.readOnly} brand={s.brand}>
      <PartsProvider off={actor.partsOff}>{children}</PartsProvider>
    </SalesShell>
  );
}
