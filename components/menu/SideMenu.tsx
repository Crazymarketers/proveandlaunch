/**
 * The side menu itself, the same on every screen: one heading per product with a plain word under it, and what the
 * product you are in can do, listed below. Longer products fold into groups, so the list stays short enough to read.
 * Headings and folds are links, not toggles: opening one and going there are the same step, and the back button undoes
 * it. Only what isn't built yet has nowhere to go; those headings unfold in place to show what is coming.
 */
"use client";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { Fragment, useState, type ReactNode } from "react";
import { placeIn, type MenuItem, type MenuSection, type SoonItem } from "./types";

/** The number of things waiting, with the words a screen reader needs to make sense of it. */
function Count({ items }: { items: readonly MenuItem[] }) {
  const n = items.reduce((sum, i) => sum + (i.count ?? 0), 0);
  const label = items.find((i) => i.count)?.countLabel;
  return n ? <span className="nav-n">{n > 99 ? "99+" : n}{label && <span className="sr-only"> {label}</span>}</span> : null;
}

const Soon = () => <span className="nav-soon">Soon</span>;

/** Neighbours with the same group become one fold; everything else stays a line of its own. */
function folds<T extends { group?: string }>(items: readonly T[]): { group?: string; items: T[] }[] {
  const out: { group?: string; items: T[] }[] = [];
  for (const i of items) {
    const last = out.at(-1);
    if (i.group && last?.group === i.group) last.items.push(i); else out.push({ group: i.group, items: [i] });
  }
  return out;
}

/** Where the current page sits in the menu, for the shells' top bars. */
export function usePlace(menu: readonly MenuSection[]) {
  // Both are null when a page is rendered outside a request (tests render the shells that way); then nothing lights up.
  return placeIn(menu, usePathname() ?? "", useSearchParams()?.toString() ?? "");
}

/** Draws the menu. `onGo` closes the phone menu once a link is followed. */
export function SideMenu({ menu, onGo }: { menu: readonly MenuSection[]; onGo: () => void }) {
  const at = usePlace(menu);
  // The "coming soon" headings the person unfolded, by key. Everything else opens by going there.
  const [peek, setPeek] = useState<readonly string[]>([]);
  const toggle = (k: string) => setPeek((p) => (p.includes(k) ? p.filter((x) => x !== k) : [...p, k]));

  const page = (it: MenuItem) => (
    <Link key={it.key} className={"nav-i" + (it === at.item ? " on" : "")} href={it.href} aria-current={it === at.item ? "page" : undefined} onClick={onGo}>
      <span className="lbl">{it.label}</span><Count items={[it]} />
    </Link>
  );
  const coming = (it: SoonItem) => <span key={it.key} className="nav-i soon"><span className="lbl">{it.label}</span><Soon /></span>;
  const fold = (name: string, open: boolean, head: ReactNode, body: ReactNode) => (
    <Fragment key={name}>{head}{open && <div className="nav-sub2" role="group" aria-label={name}>{body}</div>}</Fragment>
  );
  const inside = (s: MenuSection) => <>
    {folds(s.items).map((f) => {
      if (!f.group) return page(f.items[0]);
      const open = !!at.item && f.items.includes(at.item);
      return fold(f.group, open,
        <Link className={"nav-i nav-fold" + (open ? " open" : "")} href={f.items[0].href} onClick={onGo}><span className="lbl">{f.group}</span>{!open && <Count items={f.items} />}</Link>,
        f.items.map(page));
    })}
    {folds(s.soon ?? []).map((f) => {
      if (!f.group) return coming(f.items[0]);
      const k = `${s.key}/${f.group}`, open = peek.includes(k);
      return fold(f.group, open,
        <button type="button" className={"nav-i nav-fold" + (open ? " open" : "")} aria-expanded={open} onClick={() => toggle(k)}><span className="lbl">{f.group}</span><Soon /></button>,
        // The heading already says Soon, so the lines under it don't repeat it.
        f.items.map((it) => <span key={it.key} className="nav-i soon"><span className="lbl">{it.label}</span></span>));
    })}
  </>;

  return (
    <nav className="nav" aria-label="Main menu">
      {menu.map((s, i) => {
        const pages = s.items.length + (s.soon?.length ?? 0) > 0;
        // With one product there is nothing to choose between, so it is always open.
        const open = s === at.section || menu.length === 1 || peek.includes(s.key);
        const cls = "nav-i nav-sec" + (open ? (pages ? " open" : " on") : "");
        const name = <>
          <svg className="i" viewBox="0 0 24 24" aria-hidden="true"><path d={s.icon} /></svg>
          <span className="lbl">{s.label}{s.sub && <small>{s.sub}</small>}</span>
        </>;
        return (
          <Fragment key={s.key}>
            {s.heading && s.heading !== menu[i - 1]?.heading && <span className="nav-group nav-top">{s.heading}</span>}
            {s.href
              ? <Link className={cls} href={s.href} onClick={onGo} aria-current={s === at.section && !at.item ? (pages ? "true" : "page") : undefined}>
                  {/* Closed, the section still says something inside is waiting. */}
                  {name}{!open && <Count items={s.items} />}
                </Link>
              : <button type="button" className={cls} aria-expanded={open} onClick={() => toggle(s.key)}>{name}<Soon /></button>}
            {open && pages && <div className="nav-sub" role="group" aria-label={s.label}>{inside(s)}</div>}
          </Fragment>
        );
      })}
    </nav>
  );
}
