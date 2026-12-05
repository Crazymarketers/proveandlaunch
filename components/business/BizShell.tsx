"use client";
/**
 * The business owner workspace shell: sidebar navigation, business name and the signed-in person.
 */

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState, type ReactNode } from "react";
import { ToastProvider } from "@/components/ui/Toast";

const NAV: [string, string][] = [["/app", "Dashboard"], ["/app/team", "Team"], ["/app/sales", "Sales"], ["/app/research", "Research"], ["/marketing", "Marketing"], ["/app/billing", "Billing"], ["/app/settings", "Settings"], ["/app/activity", "Activity"]];
const TITLES: [RegExp, string][] = [[/^\/app$/, "Dashboard"], [/^\/app\/team\/.+/, "Team"], [/^\/app\/team/, "Team"], [/^\/app\/sales/, "Sales"], [/^\/app\/research/, "Research"],
  [/^\/app\/billing\/plan/, "Change plan"], [/^\/app\/billing\/credits/, "Buy credits"], [/^\/app\/billing/, "Billing"], [/^\/app\/settings/, "Settings"], [/^\/app\/activity/, "Activity"]];

/** Design: the business shell (BizHome and siblings): black side bar, white top bar with credits. */
export function BizShell({ business, me, initials, credits, children }: { business: string; me: string; initials: string; credits: number; children: ReactNode }) {
  const path = usePathname();
  const [menu, setMenu] = useState(false);
  const title = TITLES.find(([r]) => r.test(path))?.[1] ?? "Dashboard";
  const on = (h: string) => (h === "/app" ? path === "/app" : path === h || path.startsWith(h + "/"));
  const cr = credits.toLocaleString("en-US");
  return (
    <ToastProvider>
      <div className="app v3 pc bx">
        <a className="skip" href="#main">Skip to main content</a>
        <aside className={"side" + (menu ? " mo" : "")}>
          <div className="brand">
            <Link className="wm" href="/app">PROVEANDLAUNCH<sup style={{ fontSize: 9 }}>®</sup></Link>
            <button type="button" className="btn dark-link sm menu-b" aria-expanded={menu} aria-label="Show or hide menu" onClick={() => setMenu(!menu)}>Menu</button>
          </div>
          <nav className="nav" aria-label="Business">
            {NAV.map(([h, l]) => (
              <Link key={h} className={"nav-i" + (on(h) ? " on" : "")} href={h} aria-current={on(h) ? "page" : undefined} onClick={() => setMenu(false)}><span className="lbl">{l}</span></Link>
            ))}
          </nav>
          <div className="side-foot">
            <b style={{ color: "#F8F7F4" }}>{me}</b><span>Owner · {business}</span>
            <form action="/sign-in/sign-out" method="post"><button type="submit" className="linkbtn" style={{ color: "#D5F500" }}>Sign out</button></form>
          </div>
        </aside>
        <div className="main">
          <header className="top">
            <div className="stack s4"><span className="eyebrow">{business}</span><b>{title}</b></div>
            <span className="sp" />
            <Link className="btn ghost sm" href="/app/billing/credits" aria-label={`${cr} credits, buy more`}><span className="num">{cr}</span> credits</Link>
            <span className="ini s" style={{ width: 36, height: 36, fontSize: 12 }} aria-hidden="true">{initials}</span>
          </header>
          <main className="content" id="main">{children}</main>
        </div>
      </div>
    </ToastProvider>
  );
}
