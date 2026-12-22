/**
 * The tabs across the console's messaging pages (design sa-01). Links, so each tab is its own page with its own loading
 * and error state, and the browser's back button works. Counts come from the page. Only the open page's own group shows
 * (22 tabs in one strip was more than anyone could read); the side menu moves between groups.
 */

import Link from "next/link";
import { MESSAGING_GROUPS, type SmsTab } from "@/components/menu/console-menu";

/** Renders the open tab's group; `counts` puts a small number after a tab's name. */
export function SmsTabs({ on, counts }: { on: SmsTab; counts: Partial<Record<SmsTab, number>> }) {
  const group = MESSAGING_GROUPS.find((g) => g.tabs.some(([k]) => k === on))!;
  return (
    <nav className="tabs" aria-label={group.label}>
      {group.tabs.map(([k, href, label]) => (
        <Link key={k} href={href} className={"tab" + (k === on ? " on" : "")} aria-current={k === on ? "page" : undefined}>
          {label}{counts[k] ? <span className="num">{counts[k]}</span> : null}
        </Link>
      ))}
    </nav>
  );
}
