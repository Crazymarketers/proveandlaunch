/**
 * The permission-denied state for the Marketing SMS pages: SMS is an add-on, and only the owner and the Marketing
 * department send. Says what to do next instead of leaving a dead end.
 */

import Link from "next/link";

/** Renders the state; `managers` is for pages only SMS managers may open (the owner and marketing leads). */
export function NoSms({ managers }: { managers?: boolean }) {
  return (
    <section className="panel empty" style={{ maxWidth: 560 }}>
      <span className="eyebrow">SMS</span>
      <h1 className="h1">{managers ? "Only SMS managers can open this" : "SMS isn’t open to you yet"}</h1>
      <span className="small">{managers ? "API keys and webhooks are handled by the owner and marketing leads. Ask one of them if you need a key."
        : "Texting is an add-on. The owner can ask for it on the billing page; once it’s on, the owner and the Marketing department can send."}</span>
      <Link className="btn ghost" href={managers ? "/marketing/sms" : "/marketing"}>{managers ? "Back to SMS" : "Back to marketing"}</Link>
    </section>
  );
}
