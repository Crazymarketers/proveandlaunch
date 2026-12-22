/**
 * The initials button at the top right: who is signed in, their account page and Sign out. One component for every
 * workspace, so signing out is in the same place everywhere, on a phone too (where the side bar's foot is hidden).
 */
"use client";
import Link from "next/link";
import { useState } from "react";

/** The account menu. `accountHref` is the person's own page in this workspace, or null where there is none. */
export function AccountMenu({ me, initials, role, business, isOwner, accountHref = null, accountLabel = "My account" }: {
  me: string; initials: string; role: string; business: string; isOwner: boolean; accountHref?: string | null; accountLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  const esc = (e: { key: string }) => { if (e.key === "Escape") close(); };
  return (
    <div className="dd">
      <button type="button" className="ini s acct" onClick={() => setOpen(!open)} aria-label="Account menu" aria-expanded={open} aria-haspopup="menu" title={me} onKeyDown={esc}>{initials}</button>
      {open && (
        <div className="menu right acct-menu" role="menu" onKeyDown={esc}>
          <div className="acct-h"><b>{me}</b><span className="tiny muted">{role} · {business}</span></div>
          {accountHref && <Link href={accountHref} role="menuitem" onClick={close}>{accountLabel}</Link>}
          {isOwner && <Link href="/app" role="menuitem" onClick={close}>Business dashboard</Link>}
          <form action="/sign-in/sign-out" method="post"><button type="submit" className="mi out linkbtn" role="menuitem" style={{ width: "100%", textAlign: "left" }}>Sign out</button></form>
        </div>
      )}
    </div>
  );
}
