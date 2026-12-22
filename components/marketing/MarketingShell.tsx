/**
 * The marketing, research and messaging workspace shell: the shared side menu (components/menu), the research budget and
 * the signed-in person.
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

/** The workspace a shell frames when the address alone doesn't say: its name and its home page. */
export type ShellArea = { label: string; home: string };
const MARKETING: ShellArea = { label: "Marketing", home: "/marketing" };

/**
 * The marketing workspace shell: the same layout, sidebar and top bar as the sales app, with this month's research
 * budget. The menu holds only what the role allows; the server worked it out.
 */
export function MarketingShell({ business, me, initials, roleLabel, isOwner, nav, budget, readOnly = false, brand = null, area = MARKETING,
  accountHref = "/marketing/account", paused = "paid research is paused", children }: {
  business: string; me: string; initials: string; roleLabel: string; isOwner: boolean; nav: MenuSection[];
  /** The research budget button; left out where there is no research (the messaging area). */
  budget?: { limit: number | null; left: number | null }; readOnly?: boolean; brand?: ShellBrandProps; area?: ShellArea;
  /** "My account", or null where this area has none for this person. */
  accountHref?: string | null;
  /** What a read-only account stops, in the banner. */
  paused?: string; children: ReactNode;
}) {
  const [menu, setMenu] = useState(false);
  // Marketing and Research share this frame, so the name at the top follows the section, not the frame.
  const here = usePlace(nav).section?.label ?? area.label;
  const coIni = business.split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase();
  const low = !!budget && budget.limit !== null && budget.left !== null && budget.left <= Math.max(1, Math.round(budget.limit * 0.1));
  return (
    <ToastProvider>
      <div className={"app v3 pc bx sl" + (brand ? " branded" : "")} style={brand?.style as CSSProperties | undefined}>
        <a className="skip" href="#main">Skip to main content</a>
        <aside className={"side" + (menu ? " mo" : "")}>
          <div className="brand">
            <Link className="logo" href={area.home}><BrandMark brand={brand} /></Link>
            <button type="button" className="btn dark-link sm menu-b" aria-expanded={menu} aria-label="Show or hide menu" onClick={() => setMenu(!menu)}>Menu</button>
          </div>
          <SideMenu menu={nav} onGo={() => setMenu(false)} />
          <div className="side-foot">
            <span className="eyebrow">{isOwner ? "Company owner" : `Team member · ${roleLabel}`}</span><span>{business}</span>
            <PoweredBy brand={brand} />
          </div>
        </aside>
        <div className="main">
          <header className="top">
            <span className="crumb-app"><span className="co-ini" style={{ width: 28, height: 28, fontSize: 10 }} aria-hidden="true">{coIni}</span>{business} <span className="muted" style={{ fontWeight: 400 }}>/ {here}</span></span>
            <div className="top-r">
              {budget && <Link className={"btn sm " + (low ? "lime" : "ghost")} href="/marketing#budget" aria-label={budget.left === null ? "Research budget: no monthly limit" : `Research budget: ${budget.left} credits left this month`}>
                {budget.left === null ? "No budget limit" : <><span className="num">{budget.left.toLocaleString("en-US")}</span>&nbsp;credits left</>}
              </Link>}
              <AccountMenu me={me} initials={initials} role={isOwner ? "Company owner" : roleLabel} business={business} isOwner={isOwner} accountHref={accountHref} />
            </div>
          </header>
          <main className="content" id="main">
            {readOnly && (
              <div className="notice alert" role="status"><span className="grow"><b>Your account is read-only.</b> {isOwner
                ? <>A payment is overdue, so {paused}. <Link href="/app/billing">Update the card in Billing</Link> to start again.</>
                : `A payment is overdue, so ${paused} until your owner updates the card. Everything is still here.`}</span></div>
            )}
            {children}
          </main>
        </div>
      </div>
    </ToastProvider>
  );
}
