/**
 * The permission-denied state for the SMS pages: only the owner and the Marketing department send, and only SMS
 * managers (the owner and marketing leads) handle keys. Says what to do next instead of leaving a dead end.
 */

import Link from "next/link";

/** Renders the state; `managers` is for pages only SMS managers may open (the owner and marketing leads). */
export function NoSms({ managers }: { managers?: boolean }) {
  return (
    <section className="panel empty" style={{ maxWidth: 560 }}>
      <span className="eyebrow">SMS</span>
      <h1 className="h1">{managers ? "Only SMS managers can open this" : "SMS isn’t open to your role"}</h1>
      <span className="small">{managers ? "API keys and webhooks are handled by the owner and marketing leads. Ask one of them if you need a key."
        : "The owner and the Marketing department send SMS campaigns. Ask the owner if you need to send."}</span>
      <Link className="btn ghost" href={managers ? "/sms" : "/"}>{managers ? "Back to SMS" : "Back to your workspace"}</Link>
    </section>
  );
}
