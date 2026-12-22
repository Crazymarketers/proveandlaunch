/**
 * The sales app shell: the shared side menu (components/menu), the signed-in person and the call dock.
 */
"use client";
import Link from "next/link";
import { useState, type ReactNode } from "react";
import type { CSSProperties } from "react";
import { AccountMenu } from "@/components/business/AccountMenu";
import { SideMenu, usePlace } from "@/components/menu/SideMenu";
import type { MenuSection } from "@/components/menu/types";
import { BrandMark, PoweredBy, type ShellBrandProps } from "@/components/business/BrandMark";
import { ToastProvider } from "@/components/ui/Toast";

/** Design: the sales app shell (Prospects-lists and siblings). Salespeople never see the wallet, team, integrations or admin here. */
export function SalesShell({ business, me, initials, role, roleLabel = "Sales", nav, readOnly = false, brand = null, children }: { business: string; me: string; initials: string; role: "owner" | "sales"; roleLabel?: string;
  /** The person's menu, worked out on the server (components/menu/business-menu.ts). */
  nav: MenuSection[]; readOnly?: boolean; brand?: ShellBrandProps; children: ReactNode }) {
  const [menu, setMenu] = useState(false);
  const { section } = usePlace(nav);
  const coIni = business.split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase();
  return (
    <ToastProvider>
      <div className={"app v3 pc bx sl" + (brand ? " branded" : "")} style={brand?.style as CSSProperties | undefined}>
        <a className="skip" href="#main">Skip to main content</a>
        <aside className={"side" + (menu ? " mo" : "")}>
          <div className="brand">
            <Link className="logo" href="/sales"><BrandMark brand={brand} /></Link>
            <button type="button" className="btn dark-link sm menu-b" aria-expanded={menu} aria-label="Show or hide menu" onClick={() => setMenu(!menu)}>Menu</button>
          </div>
          <SideMenu menu={nav} onGo={() => setMenu(false)} />
          <div className="side-foot">
            <span className="eyebrow">{role === "owner" ? "Company owner" : `Team member · ${roleLabel}`}</span><span>{business}</span>
            <PoweredBy brand={brand} />
          </div>
        </aside>
        <div className="main">
          <header className="top">
            <span className="crumb-app"><span className="co-ini" style={{ width: 28, height: 28, fontSize: 10 }} aria-hidden="true">{coIni}</span>{business} <span className="muted" style={{ fontWeight: 400 }}>/ {section?.label ?? "Sales"}</span></span>
            <div className="top-r">
              <AccountMenu me={me} initials={initials} role={role === "owner" ? "Company owner" : `Team member · ${roleLabel}`} business={business} isOwner={role === "owner"} accountHref="/sales/settings" accountLabel="My profile" />
            </div>
          </header>
          <main className="content" id="main">
            {readOnly && (
              <div className="notice alert" role="status"><span className="grow"><b>Your account is read-only.</b> {role === "owner"
                ? <>A payment is overdue, so selling is paused. Everything is still here. <Link href="/app/billing">Update the card in Billing</Link> to start again.</>
                : "A payment is overdue, so selling is paused until your owner updates the card. You can still see your leads and notes, and nothing has been deleted."}</span></div>
            )}
            {children}
          </main>
        </div>
      </div>
    </ToastProvider>
  );
}
