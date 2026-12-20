"use client";
/**
 * The sales app shell: sidebar navigation as drawn, the signed-in person and the call dock.
 */

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useState, type ReactNode } from "react";
import type { CSSProperties } from "react";
import { BrandMark, PoweredBy, type ShellBrandProps } from "@/components/business/BrandMark";
import { ToastProvider } from "@/components/ui/Toast";

/** Icons as drawn in the sales sidebar (SHELL v3). */
const IC = {
  grid: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z",
  search: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM21 21l-5-5",
  lists: "M4 6h16M4 12h16M4 18h10",
  cols: "M4 4h16v16H4zM9.5 4v16M14.5 4v16",
  cal: "M4 6h16v14H4zM4 10h16M8 3v4M16 3v4",
  radio: "M5 12a7 7 0 0 1 14 0M8.5 12a3.5 3.5 0 0 1 7 0M12 12h.01M3 19l3-3M21 19l-3-3",
  mail: "M3 6h18v12H3zM3 7l9 6 9-6",
  phone: "M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2zM15 3a6 6 0 0 1 6 6M15 7a2 2 0 0 1 2 2",
  meet: "M4 6h16v14H4zM4 10h16M8 3v4M16 3v4M9 15l2 2 4-4",
  seq: "M5 4h4v4H5zM15 10h4v4h-4zM5 16h4v4H5zM9 6h3a3 3 0 0 1 3 3v1M9 18h3a3 3 0 0 0 3-3v-1",
  spark: "M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8z",
};
/** The SMS area's icon, the same speech bubble as in the SMS and Marketing menus. */
const SMS_ICON = "M4 5h16v11H9l-5 4zM8 10h8M8 13h5";
type Item = { href: string; label: string; icon: string; on: (path: string, view: string | null) => boolean };
const NAV: Item[] = [
  { href: "/sales", label: "Overview", icon: IC.grid, on: (p) => p === "/sales" },
  { href: "/sales/autopilot", label: "Autopilot", icon: IC.spark, on: (p) => p.startsWith("/sales/autopilot") },
  { href: "/sales/floor", label: "Sales Floor", icon: IC.radio, on: (p) => p.startsWith("/sales/floor") },
  { href: "/sales/prospects", label: "Find prospects", icon: IC.search, on: (p) => p.startsWith("/sales/prospects") },
  { href: "/sales/lists", label: "Prospect lists", icon: IC.lists, on: (p) => p.startsWith("/sales/lists") },
  { href: "/sales/inbox", label: "Inbox", icon: IC.mail, on: (p) => p.startsWith("/sales/inbox") },
  { href: "/sales/pipeline", label: "Pipeline", icon: IC.cols, on: (p, v) => (p.startsWith("/sales/pipeline") && v !== "follow") || p.startsWith("/sales/leads") },
  { href: "/sales/pipeline?view=follow", label: "Follow-ups", icon: IC.cal, on: (p, v) => p.startsWith("/sales/pipeline") && v === "follow" },
  { href: "/sales/conversations", label: "Conversations", icon: IC.phone, on: (p) => p.startsWith("/sales/conversations") },
  { href: "/sales/meetings", label: "Meetings", icon: IC.meet, on: (p) => p.startsWith("/sales/meetings") },
  { href: "/sales/sequences", label: "Sequences", icon: IC.seq, on: (p) => p.startsWith("/sales/sequences") },
];

/** Design: the sales app shell (Prospects-lists and siblings). Salespeople never see the wallet, team, integrations or admin here. */
export function SalesShell({ business, me, initials, role, roleLabel = "Sales", showSearch, newMatches = 0, readOnly = false, brand = null, sms = false, children }: { business: string; me: string; initials: string; role: "owner" | "sales"; roleLabel?: string; showSearch: boolean; newMatches?: number; readOnly?: boolean; brand?: ShellBrandProps;
  /** Adds the link to Sales SMS (the department's own SMS space, owner 20 Dec 2026) when the server allows sms.send. */
  sms?: boolean; children: ReactNode }) {
  const path = usePathname();
  const view = useSearchParams().get("view");
  const [menu, setMenu] = useState(false);
  const [acct, setAcct] = useState(false);
  const coIni = business.split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase();
  const items = [...NAV.filter((n) => showSearch || n.href !== "/sales/prospects"),
    ...(sms ? [{ href: "/sms", label: "SMS", icon: SMS_ICON, on: (p: string) => p.startsWith("/sms") }] : [])];
  return (
    <ToastProvider>
      <div className={"app v3 pc bx sl" + (brand ? " branded" : "")} style={brand?.style as CSSProperties | undefined}>
        <a className="skip" href="#main">Skip to main content</a>
        <aside className={"side" + (menu ? " mo" : "")}>
          <div className="brand">
            <Link className="logo" href="/sales"><BrandMark brand={brand} /></Link>
            <button type="button" className="btn dark-link sm menu-b" aria-expanded={menu} aria-label="Show or hide menu" onClick={() => setMenu(!menu)}>Menu</button>
          </div>
          <nav className="nav" aria-label="Sales">
            <span className="nav-group">Sales</span>
            {items.map((n) => {
              const on = n.on(path, view);
              return (
                <Link key={n.href} className={"nav-i" + (on ? " on" : "")} href={n.href} aria-current={on ? "page" : undefined} onClick={() => setMenu(false)} title={n.label}>
                  <svg className="i" viewBox="0 0 24 24" aria-hidden="true"><path d={n.icon} /></svg><span className="lbl">{n.label}</span>
                  {n.href === "/sales/prospects" && newMatches > 0 && <span className="nav-n" style={{ marginLeft: "auto", background: "#D5F500", color: "#111", borderRadius: 3, padding: "0 6px", fontSize: 11, fontWeight: 700, lineHeight: "18px" }}>{newMatches > 99 ? "99+" : newMatches}<span className="sr-only"> new matches from saved searches</span></span>}
                </Link>
              );
            })}
          </nav>
          <div className="side-foot">
            <span className="eyebrow">{role === "owner" ? "Company owner" : `Team member · ${roleLabel}`}</span><span>{business}</span>
            {role === "owner" && <Link href="/app" style={{ color: "#D5F500" }}>Business dashboard</Link>}
            <PoweredBy brand={brand} />
          </div>
        </aside>
        <div className="main">
          <header className="top">
            <span className="crumb-app"><span className="co-ini" style={{ width: 28, height: 28, fontSize: 10 }} aria-hidden="true">{coIni}</span>{business} <span className="muted" style={{ fontWeight: 400 }}>/ Sales</span></span>
            <div className="top-r">
              <div className="dd">
                <button type="button" className="ini s acct" onClick={() => setAcct(!acct)} aria-label="Account menu" aria-expanded={acct} aria-haspopup="menu" title={me}
                  onKeyDown={(e) => { if (e.key === "Escape") setAcct(false); }}>{initials}</button>
                {acct && (
                  <div className="menu right acct-menu" role="menu" onKeyDown={(e) => { if (e.key === "Escape") setAcct(false); }}>
                    <div className="acct-h"><b>{me}</b><span className="tiny muted">{role === "owner" ? "Company owner" : `Team member · ${roleLabel}`} · {business}</span></div>
                    <Link href="/sales/settings" role="menuitem" onClick={() => setAcct(false)}>My profile</Link>
                    {role === "owner" && <Link href="/app" role="menuitem">Business dashboard</Link>}
                    <form action="/sign-in/sign-out" method="post"><button type="submit" className="mi out linkbtn" role="menuitem" style={{ width: "100%", textAlign: "left" }}>Sign out</button></form>
                  </div>
                )}
              </div>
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
