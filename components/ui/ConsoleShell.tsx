"use client";
/**
 * The platform console shell (client): sidebar, search across businesses and partners, health dot and open alert
 * count.
 */

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useMemo, useState, type ReactNode } from "react";
import { ToastProvider } from "./Toast";

const NAV: { href: string; label: string; d: string; match?: RegExp }[] = [
  { href: "/console", label: "Overview", d: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z", match: /^\/console(\/revenue)?$/ },
  { href: "/console/businesses", label: "Businesses", d: "M4 20V6l8-3 8 3v14M9 20v-5h6v5" },
  { href: "/console/products", label: "Products & partners", d: "M3 7l9-4 9 4-9 4zM3 12l9 4 9-4M3 17l9 4 9-4" },
  { href: "/console/plans", label: "Plans & pricing", d: "M20 12.5 12.5 20 4 11.5V4h7.5zM8 8h.01" },
  { href: "/console/integrations", label: "Integrations", d: "M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0zM12 17v4" },
  { href: "/console/research", label: "Research engines", d: "M9 3h6M10 3v6l-5 9a2 2 0 0 0 1.7 3h10.6a2 2 0 0 0 1.7-3l-5-9V3M7.5 15h9" },
  { href: "/console/sms", label: "SMS gateway", d: "M4 5h16v11H9l-5 4zM8 10h8M8 13h5" },
  { href: "/console/voice", label: "Voice network", d: "M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2" },
  { href: "/console/routing", label: "Provider routing", d: "M4 6h6l4 6-4 6H4M14 12h6M17 9l3 3-3 3" },
  { href: "/console/oversight", label: "Customer data oversight", d: "M12 3l8 3v6c0 4.5-3.4 8.2-8 9-4.6-.8-8-4.5-8-9V6z" },
  { href: "/console/privacy", label: "Opt-outs & deletion", d: "M12 3a4 4 0 0 1 4 4v3H8V7a4 4 0 0 1 4-4zM6 10h12v10H6zM9 15h6" },
  { href: "/console/security", label: "Security alerts", d: "M12 4l9 16H3zM12 10v4M12 17h.01" },
  { href: "/console/staff", label: "Staff & sign-out", d: "M9 11a4 4 0 100-8 4 4 0 000 8zM2 21a7 7 0 0114 0M17 11l2 2 4-4" },
  { href: "/console/learning", label: "Engine accuracy", d: "M4 19h16M6 16l4-5 3 3 5-7" },
  { href: "/console/health", label: "System health", d: "M3 12h4l2.5-6 5 12 2.5-6h4" },
  { href: "/console/audit", label: "Audit log", d: "M6 3h9l4 4v14H6zM14 3v5h5M9 12h7M9 16h7" },
];

const PAGES: [string, string][] = [
  ["Overview", "/console"], ["Revenue & margin", "/console/revenue"], ["Businesses", "/console/businesses"],
  ["Create a business", "/console/businesses/new"], ["Products & partners", "/console/products"], ["Plans & pricing", "/console/plans"],
  ["Credit balances", "/console/plans/credits"], ["Integrations", "/console/integrations"], ["Keys & webhooks", "/console/integrations/keys"],
  ["Research engines", "/console/research"], ["SMS gateway", "/console/sms"], ["SMS partners", "/console/sms/partners"], ["SMS routes & prices", "/console/sms/routes"], ["SMS sender IDs", "/console/sms/senders"], ["SMS replies by country", "/console/sms/countries"], ["Voice network", "/console/voice"], ["Provider routing", "/console/routing"], ["Customer data oversight", "/console/oversight"], ["Support access", "/console/oversight/access"], ["Opt-outs & deletion", "/console/privacy"],
  ["Security alerts", "/console/security"], ["Staff & sign-out", "/console/staff"], ["SMS feature switches", "/console/sms/features"], ["ID checks", "/console/sms/kyc"], ["Engine accuracy", "/console/learning"], ["System health", "/console/health"], ["Audit log", "/console/audit"],
];

/** One search result. */
export type SearchItem = { label: string; type: "Business" | "Partner"; href: string };

/** Top-bar title for the current page, from the design's page names. */
function titleFor(path: string): string {
  const exact = PAGES.find(([, h]) => h === path);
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
export function ConsoleShell({ user, openAlerts, health, search, children }: {
  user: { name: string; initials: string };
  openAlerts: number;
  health: { label: string; ok: boolean };
  search: SearchItem[];
  children: ReactNode;
}) {
  const path = usePathname();
  const title = titleFor(path);
  const [menu, setMenu] = useState(false);
  const [q, setQ] = useState("");
  const hits = useMemo(() => {
    const s = q.trim().toLowerCase();
    if (!s) return [];
    return [
      ...search.filter((x) => x.label.toLowerCase().includes(s)),
      ...PAGES.filter(([l]) => l.toLowerCase().includes(s)).map(([label, href]) => ({ label, type: "Page" as const, href })),
    ].slice(0, 8);
  }, [q, search]);

  const isOn = (n: (typeof NAV)[number]) =>
    n.match ? n.match.test(path) : path === n.href || path.startsWith(n.href + "/");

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
          <nav className="nav" aria-label="Platform">
            {NAV.map((n) => {
              const on = isOn(n);
              return (
                <Link key={n.href} className={"nav-i" + (on ? " on" : "")} href={n.href} aria-current={on ? "page" : undefined} onClick={() => setMenu(false)}>
                  <svg className="i" viewBox="0 0 24 24" aria-hidden="true"><path d={n.d} /></svg>
                  <span className="lbl">{n.label}</span>
                  {n.href === "/console/security" && openAlerts > 0 && (
                    <span className="tag lime" style={{ marginLeft: "auto", fontSize: 12 }} aria-label={`${openAlerts} open`}>{openAlerts}</span>
                  )}
                </Link>
              );
            })}
          </nav>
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
