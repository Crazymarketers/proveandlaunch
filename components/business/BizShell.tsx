/**
 * The business owner workspace shell: sidebar navigation, business name and the signed-in person. The menu comes from
 * the server (components/menu/business-menu.ts), so it only lists sections of products the business has; the
 * server refuses the rest anyway. A branded app shows the business's own name, logo and colours instead of the platform's.
 */
"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState, type ReactNode } from "react";
import { SideMenu } from "@/components/menu/SideMenu";
import type { MenuSection } from "@/components/menu/types";
import { ToastProvider } from "@/components/ui/Toast";
import type { CSSProperties } from "react";
import { AccountMenu } from "./AccountMenu";
import { BrandMark, PoweredBy, type ShellBrandProps } from "./BrandMark";

const TITLES: [RegExp, string][] = [[/^\/app$/, "Dashboard"], [/^\/app\/today/, "Today"], [/^\/app\/results/, "Results"], [/^\/app\/agents/, "Agents"],
  [/^\/app\/approvals/, "Approvals"], [/^\/app\/specialist/, "Specialist"], [/^\/app\/team\/.+/, "Team"], [/^\/app\/team/, "Team"], [/^\/app\/sales/, "Sales"], [/^\/app\/research/, "Research"],
  [/^\/app\/billing\/plan/, "Change plan"], [/^\/app\/billing\/credits/, "Buy credits"], [/^\/app\/billing/, "Billing"], [/^\/app\/settings/, "Settings"], [/^\/app\/activity/, "Activity"]];

/** Design: the business shell (BizHome and siblings): black side bar, white top bar with credits. */
export function BizShell({ business, me, initials, credits, nav, home = "/app", brand = null, children }: {
  business: string; me: string; initials: string; credits: number; nav: MenuSection[]; home?: string; brand?: ShellBrandProps; children: ReactNode;
}) {
  const path = usePathname();
  const [menu, setMenu] = useState(false);
  const title = TITLES.find(([r]) => r.test(path))?.[1] ?? "Dashboard";
  const cr = credits.toLocaleString("en-US");
  return (
    <ToastProvider>
      <div className={"app v3 pc bx" + (brand ? " branded" : "")} style={brand?.style as CSSProperties | undefined}>
        <a className="skip" href="#main">Skip to main content</a>
        <aside className={"side" + (menu ? " mo" : "")}>
          <div className="brand">
            <Link className="wm" href={home}><BrandMark brand={brand} /></Link>
            <button type="button" className="btn dark-link sm menu-b" aria-expanded={menu} aria-label="Show or hide menu" onClick={() => setMenu(!menu)}>Menu</button>
          </div>
          <SideMenu menu={nav} onGo={() => setMenu(false)} />
          <div className="side-foot">
            <b style={{ color: "#F8F7F4" }}>{me}</b><span>Owner · {business}</span>
            <form action="/sign-in/sign-out" method="post"><button type="submit" className="linkbtn" style={{ color: "#D5F500" }}>Sign out</button></form>
            <PoweredBy brand={brand} />
          </div>
        </aside>
        <div className="main">
          <header className="top">
            <div className="stack s4"><span className="eyebrow">{business}</span><b>{title}</b></div>
            <span className="sp" />
            <Link className="btn ghost sm" href="/app/billing/credits" aria-label={`${cr} credits, buy more`}><span className="num">{cr}</span> credits</Link>
            <AccountMenu me={me} initials={initials} role="Company owner" business={business} isOwner accountHref="/app/settings" accountLabel="Settings" />
          </header>
          <main className="content" id="main">{children}</main>
        </div>
      </div>
    </ToastProvider>
  );
}
