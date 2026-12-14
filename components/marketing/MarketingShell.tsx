"use client";
/**
 * The marketing workspace shell: sidebar navigation (items the server allows), the approvals count and notifications.
 */

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Fragment, useState, type ReactNode } from "react";
import type { CSSProperties } from "react";
import { BrandMark, PoweredBy, type ShellBrandProps } from "@/components/business/BrandMark";
import { ToastProvider } from "@/components/ui/Toast";

/** One sidebar item; items that share a group are listed under its heading, in order (owner, 14 Dec 2026). */
export type ShellNavItem = { key: string; label: string; href: string; icon: string; group?: string };

/** Which workspace the shell frames: Marketing (default) or SMS, its own area since 14 Dec 2026. */
export type ShellArea = { label: string; home: string };
const MARKETING: ShellArea = { label: "Marketing", home: "/marketing" };
const OVERVIEW = "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z";

/**
 * The marketing workspace shell: the same layout, sidebar and top bar as the sales app, with the Marketing menu and
 * this month's research budget. Only items the role allows are passed in.
 */
export function MarketingShell({ business, me, initials, roleLabel, isOwner, items, waiting, budget, readOnly = false, brand = null, area = MARKETING,
  accountHref = "/marketing/account", paused = "paid research is paused", children }: {
  business: string; me: string; initials: string; roleLabel: string; isOwner: boolean; items: ShellNavItem[]; waiting: number;
  /** The research budget button; left out where there is no research (the SMS area). */
  budget?: { limit: number | null; left: number | null }; readOnly?: boolean; brand?: ShellBrandProps; area?: ShellArea;
  /** "My account", or null where this area has none for this person. */
  accountHref?: string | null;
  /** What a read-only account stops, in the banner. */
  paused?: string; children: ReactNode;
}) {
  const path = usePathname();
  const [menu, setMenu] = useState(false);
  const [acct, setAcct] = useState(false);
  const coIni = business.split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase();
  const all: ShellNavItem[] = [{ key: "overview", label: "Overview", href: area.home, icon: OVERVIEW }, ...items];
  const on = (h: string) => (h === area.home ? path === area.home : path === h || path.startsWith(h + "/"));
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
          <nav className="nav" aria-label={area.label}>
            <span className="nav-group">{area.label}</span>
            {all.map((n, i) => (
              <Fragment key={n.key}>
              {n.group && n.group !== all[i - 1]?.group && <span className="nav-group">{n.group}</span>}
              <Link className={"nav-i" + (on(n.href) ? " on" : "")} href={n.href} aria-current={on(n.href) ? "page" : undefined} onClick={() => setMenu(false)} title={n.label}>
                <svg className="i" viewBox="0 0 24 24" aria-hidden="true"><path d={n.icon} /></svg><span className="lbl">{n.label}</span>
                {n.key === "approvals" && waiting > 0 && <span className="nav-n" style={{ marginLeft: "auto", background: "#D5F500", color: "#111", borderRadius: 3, padding: "0 6px", fontSize: 11, fontWeight: 700, lineHeight: "18px" }}>{waiting > 99 ? "99+" : waiting}<span className="sr-only"> waiting for your decision</span></span>}
              </Link>
              </Fragment>
            ))}
          </nav>
          <div className="side-foot">
            <span className="eyebrow">{isOwner ? "Company owner" : `Team member · ${roleLabel}`}</span><span>{business}</span>
            {isOwner && <Link href="/app" style={{ color: "#D5F500" }}>Business dashboard</Link>}
            <PoweredBy brand={brand} />
          </div>
        </aside>
        <div className="main">
          <header className="top">
            <span className="crumb-app"><span className="co-ini" style={{ width: 28, height: 28, fontSize: 10 }} aria-hidden="true">{coIni}</span>{business} <span className="muted" style={{ fontWeight: 400 }}>/ {area.label}</span></span>
            <div className="top-r">
              {budget && <Link className={"btn sm " + (low ? "lime" : "ghost")} href="/marketing#budget" aria-label={budget.left === null ? "Research budget: no monthly limit" : `Research budget: ${budget.left} credits left this month`}>
                {budget.left === null ? "No budget limit" : <><span className="num">{budget.left.toLocaleString("en-US")}</span>&nbsp;credits left</>}
              </Link>}
              <div className="dd">
                <button type="button" className="ini s acct" onClick={() => setAcct(!acct)} aria-label="Account menu" aria-expanded={acct} aria-haspopup="menu" title={me}
                  onKeyDown={(e) => { if (e.key === "Escape") setAcct(false); }}>{initials}</button>
                {acct && (
                  <div className="menu right acct-menu" role="menu" onKeyDown={(e) => { if (e.key === "Escape") setAcct(false); }}>
                    <div className="acct-h"><b>{me}</b><span className="tiny muted">{isOwner ? "Company owner" : roleLabel} · {business}</span></div>
                    {isOwner && <Link href="/app" role="menuitem">Business dashboard</Link>}
                    {accountHref && <Link href={accountHref} role="menuitem" onClick={() => setAcct(false)}>My account</Link>}
                    <form action="/sign-in/sign-out" method="post"><button type="submit" className="mi out linkbtn" role="menuitem" style={{ width: "100%", textAlign: "left" }}>Sign out</button></form>
                  </div>
                )}
              </div>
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
