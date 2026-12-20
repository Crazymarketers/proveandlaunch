/**
 * The permission-denied state for the SMS pages: every department sends (owner, 20 Dec 2026), but only SMS managers
 * (the owner and marketing leads) handle keys, and only the owner sets allowances. Says what to do next instead of
 * leaving a dead end.
 */

import Link from "next/link";

/** Renders the state; `managers` is for pages only SMS managers may open, `owner` for pages only the owner may open. */
export function NoSms({ managers, owner }: { managers?: boolean; owner?: boolean }) {
  const title = owner ? "Only the owner can open this" : managers ? "Only SMS managers can open this" : "SMS isn’t open to your role";
  const line = owner ? "The owner decides how much SMS each person can send. Ask them if you need more."
    : managers ? "API keys and webhooks are handled by the owner and marketing leads. Ask one of them if you need a key."
    : "Your role doesn’t send SMS. Ask the owner if you need to send.";
  return (
    <section className="panel empty" style={{ maxWidth: 560 }}>
      <span className="eyebrow">SMS</span>
      <h1 className="h1">{title}</h1>
      <span className="small">{line}</span>
      <Link className="btn ghost" href={managers || owner ? "/sms" : "/"}>{managers || owner ? "Back to SMS" : "Back to your workspace"}</Link>
    </section>
  );
}
