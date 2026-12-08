import type { ReactNode } from "react";
import Link from "next/link";
import { SalesShell } from "@/components/sales/SalesShell";
import { shell } from "@/modules/business/overview";
import { withTenant } from "@/shared/db/tenant";
import { initials } from "@/shared/format";
import { salesPage } from "./page-guard";
import { ROLE_LABEL, type TenantRole } from "@/modules/identity/permissions";
import "@/styles/sales.css";

/** Prospect search and the company page (approved on the canvas). */
const SHOW_SEARCH = true;

export default async function SalesLayout({ children }: { children: ReactNode }) {
  const actor = await salesPage();
  if (!actor) {
    return (
      <div className="pc bx" style={{ minHeight: "100vh", padding: "40px 16px", background: "#F8F7F4" }}>
        <main id="main" className="panel empty" style={{ margin: "40px auto", maxWidth: 520 }}>
          <span className="eyebrow">Restricted</span>
          <h1 className="h1">Only the sales team and the owner can open the sales app</h1>
          <span className="small">Your role doesn’t include selling. Ask the owner if you need something from here.</span>
          <Link className="btn lime" href="/app">Back to your dashboard</Link>
        </main>
      </div>
    );
  }
  const s = await withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as TenantRole }, (q) => shell(q, actor.tenantId!, actor.userId));
  return (
    <SalesShell business={s.business} me={s.me} initials={initials(s.me || s.business)} roleLabel={actor.role === "owner" ? "Company owner" : `Team member · ${ROLE_LABEL[actor.role]}`} owner={actor.role === "owner"} showSearch={SHOW_SEARCH}>
      {children}
    </SalesShell>
  );
}
