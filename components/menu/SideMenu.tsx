/**
 * The side menu itself, the same on every screen: one heading per product, and the pages of the product you are in
 * listed under it. The other products stay one line each, so the menu is short enough to read at a glance. Headings are
 * links, not toggles: opening a product and going there are the same step, and the back button undoes it.
 */
"use client";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { Fragment } from "react";
import { placeIn, type MenuItem, type MenuSection } from "./types";

/** The number of things waiting, with the words a screen reader needs to make sense of it. */
function Count({ n, label }: { n?: number; label?: string }) {
  return n ? <span className="nav-n">{n > 99 ? "99+" : n}{label && <span className="sr-only"> {label}</span>}</span> : null;
}

/** Where the current page sits in the menu, for the shells' top bars. */
export function usePlace(menu: readonly MenuSection[]) {
  // Both are null when a page is rendered outside a request (tests render the shells that way); then nothing lights up.
  return placeIn(menu, usePathname() ?? "", useSearchParams()?.get("view") ?? null);
}

/** Draws the menu. `onGo` closes the phone menu once a link is followed. */
export function SideMenu({ menu, onGo }: { menu: readonly MenuSection[]; onGo: () => void }) {
  const at = usePlace(menu);
  // With one product there is nothing to choose between, so its pages are the menu, with the icons they always had.
  const only = menu.length === 1 ? menu[0] : null;
  const pages = (s: MenuSection) => s.items.map((it: MenuItem, i) => (
    <Fragment key={it.href}>
      {it.group && it.group !== s.items[i - 1]?.group && <span className="nav-group">{it.group}</span>}
      <Link className={"nav-i" + (it === at.item ? " on" : "")} href={it.href} aria-current={it === at.item ? "page" : undefined} onClick={onGo}>
        {only && it.icon && <svg className="i" viewBox="0 0 24 24" aria-hidden="true"><path d={it.icon} /></svg>}
        <span className="lbl">{it.label}</span><Count n={it.count} label={it.countLabel} />
      </Link>
    </Fragment>
  ));
  return (
    <nav className="nav" aria-label="Main menu">
      {only ? <><span className="nav-group">{only.label}</span>{pages(only)}</> : menu.map((s) => {
        const open = s === at.section;
        const waiting = s.items.filter((i) => i.count);
        return (
          <Fragment key={s.key}>
            <Link className={"nav-i nav-sec" + (open ? (s.items.length ? " open" : " on") : "")} href={s.href} onClick={onGo}
              aria-current={open && !at.item ? (s.items.length ? "true" : "page") : undefined}>
              <svg className="i" viewBox="0 0 24 24" aria-hidden="true"><path d={s.icon} /></svg><span className="lbl">{s.label}</span>
              {/* Closed, the section still says something inside is waiting. */}
              {!open && <Count n={waiting.reduce((n, i) => n + (i.count ?? 0), 0)} label={waiting[0]?.countLabel} />}
            </Link>
            {open && s.items.length > 0 && <div className="nav-sub" role="group" aria-label={s.label}>{pages(s)}</div>}
          </Fragment>
        );
      })}
    </nav>
  );
}
