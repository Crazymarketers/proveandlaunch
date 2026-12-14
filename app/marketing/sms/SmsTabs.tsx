"use client";
/**
 * The tabs across the Marketing department's SMS pages (design mk-01). Developers shows only to people who may manage
 * keys (sms.manage); the page checks that permission on the server too. On a phone the row scrolls, so the open tab
 * is scrolled into view (finding S-161).
 */

import Link from "next/link";
import { useEffect, useRef } from "react";

const TABS = [
  ["overview", "/marketing/sms", "Overview"], ["campaigns", "/marketing/sms/campaigns", "Campaigns"], ["replies", "/marketing/sms/replies", "Inbox"],
  ["senders", "/marketing/sms/senders", "Sender IDs"], ["developers", "/marketing/sms/developers", "Developers"],
] as const;

/** Which tab is open. */
export type SmsTab = (typeof TABS)[number][0];

/** Renders the tabs. */
export function SmsTabs({ on, manage }: { on: SmsTab; manage: boolean }) {
  const open = useRef<HTMLAnchorElement>(null);
  useEffect(() => { open.current?.scrollIntoView({ block: "nearest", inline: "center" }); }, [on]);
  return (
    <nav className="tabs" aria-label="SMS">
      {TABS.filter(([k]) => manage || k !== "developers").map(([k, href, label]) => (
        <Link key={k} ref={k === on ? open : undefined} href={href} className={"tab" + (k === on ? " on" : "")} aria-current={k === on ? "page" : undefined}>{label}</Link>
      ))}
    </nav>
  );
}
