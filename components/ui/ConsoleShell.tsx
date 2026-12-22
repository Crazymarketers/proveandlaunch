"use client";
/**
 * The platform console shell (client): the shared side menu (components/menu), search across businesses and partners, health dot and open alert
 * count.
 */

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useMemo, useState, type ReactNode } from "react";
import { SideMenu } from "@/components/menu/SideMenu";
import type { MenuSection } from "@/components/menu/types";
import { ToastProvider } from "./Toast";

/** One search result. */
export type SearchItem = { label: string; type: "Business" | "Partner"; href: string };

/** Top-bar title for the current page, from the design's page names. */
function titleFor(path: string, pages: readonly [string, string][]): string {
  const exact = pages.find(([, h]) => h === path);
  if (exact) return exact[0];
  if (/^\/console\/businesses\/[^/]+/.test(path)) return "Business";
  if (/^\/console\/integrations\/[^/]+/.test(path)) return "Integration";
  if (/^\/console\/routing\/.+/.test(path)) return "Change routing";
  if (/^\/console\/security\/.+/.test(path)) return "Security alert";
  if (/^\/console\/health\/.+/.test(path)) return "Incident";
  if (/^\/console\/audit\/.+/.test(path)) return "Audit event";
  return "Console";
}

/** Renders the console shell around a page. */
export function ConsoleShell({ user, nav, pages, health, search, children }: {
  user: { name: string; initials: string };
  /** The areas and pages this staff member can open, worked out on the server (components/menu/console-menu.ts). */
  nav: MenuSection[]; pages: [string, string][];
  health: { label: string; ok: boolean };
  search: SearchItem[];
  children: ReactNode;
}) {
  const path = usePathname();
  const title = titleFor(path, pages);
  const [menu, setMenu] = useState(false);
  const [q, setQ] = useState("");
  const hits = useMemo(() => {
    const s = q.trim().toLowerCase();
    if (!s) return [];
    return [
      ...search.filter((x) => x.label.toLowerCase().includes(s)),
      ...pages.filter(([l]) => l.toLowerCase().includes(s)).map(([label, href]) => ({ label, type: "Page" as const, href })),
    ].slice(0, 8);
  }, [q, search, pages]);

  return (
    <ToastProvider>
      <div className="app v3 pc">
        <a className="skip" href="#main">Skip to main content</a>
        <aside className={"side" + (menu ? " mo" : "")}>
          <div className="brand">
            <Link className="wm" href="/console">CONSOLE</Link>
            <button type="button" className="btn dark-link sm menu-b" aria-expanded={menu} aria-label="Show or hide menu" onClick={() => setMenu(!menu)}>Menu</button>
          </div>
          <span className="tag lime" style={{ alignSelf: "flex-start", marginLeft: 8 }}>Platform · internal</span>
          <SideMenu menu={nav} onGo={() => setMenu(false)} />
          <div className="side-foot">
            <span className="eyebrow">Every action is logged</span>
            <span>Changes made here are written to the audit log.</span>
            <Link href="/console/security#my-sign-in" style={{ color: "#D5F500" }}>Your two-step sign-in</Link>
            <form action="/staff-sign-in/sign-out" method="post"><button type="submit" className="linkbtn" style={{ color: "#D5F500" }}>Sign out</button></form>
          </div>
        </aside>
        <div className="main">
          <header className="top">
            <div className="stack s4"><span className="eyebrow">Platform console · production (demo)</span><b>{title}</b></div>
            <span className="sp" />
            <div className="sr" role="search">
              {/* type=search and a plain name keep the browser from treating this as an address field and autofilling it. */}
              <input type="search" name="console-find" id="console-find" autoComplete="off" autoCorrect="off" spellCheck={false} data-1p-ignore="true" data-lpignore="true" data-bwignore="true" data-form-type="other"
                value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a business, partner or page" aria-label="Find a business, partner or page"
                onKeyDown={(e) => { if (e.key === "Escape") setQ(""); }} />
              {q.trim() && (
                <div className="srx">
                  {hits.map((x) => (
                    <Link key={x.type + x.href + x.label} href={x.href} onClick={() => setQ("")}><b>{x.label}</b><span className="muted">{x.type}</span></Link>
                  ))}
                  {!hits.length && <p>Nothing matches. Try a business or partner name.</p>}
                </div>
              )}
            </div>
            <Link href="/console/health" style={{ textDecoration: "none" }}><span className={"st " + (health.ok ? "ok" : "warn")}>{health.label}</span></Link>
            <span className="ini s" style={{ background: "#D5F500", color: "#111", width: 34, height: 34, fontSize: 11 }} title={`${user.name} · Super admin`}>{user.initials}</span>
          </header>
          <main className="content" id="main">{children}</main>
        </div>
      </div>
    </ToastProvider>
  );
}
