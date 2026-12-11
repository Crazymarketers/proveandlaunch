"use client";
/**
 * Page `/app/billing/credits`, the view part. Permission checked on the server by the page: `billing.manage`.
 * Shows the balance and credit packs; buying goes through Stripe Checkout, so card details never reach us.
 */
import Link from "next/link";
import { useState } from "react";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { useRun } from "@/components/console/useRun";
import { CheckoutReturn } from "@/components/business/CheckoutReturn";
import { money, num } from "@/shared/format";
import * as A from "../../actions";

/** Buy credits: the balance, the credit packs (paid through Stripe Checkout) and what each kind of work costs. */
export function CreditsView({ checkout, connected, balance, packs, ops }: {
  checkout: string | null; connected: boolean; balance: number; packs: { credits: number; dollars: number }[]; ops: { label: string; credits: number }[];
}) {
  const { run, pending } = useRun();
  const { ask, dialog } = useConfirm();
  const [k, setK] = useState(packs[1]?.credits ?? packs[0]?.credits ?? 0);
  const pack = packs.find((p) => p.credits === k) ?? packs[0];
  const go = () => ask({ title: `Buy ${num(pack.credits)} credits for ${money(pack.dollars)}?`, description: `Your balance goes from ${num(balance)} to ${num(balance + pack.credits)} once the payment goes through.`, verb: "Buy credits" },
    () => run(A.startCheckout({ kind: "credits", credits: pack.credits }), { onOk: (r) => { if (typeof r.data?.url === "string") window.location.assign(r.data.url); } }));
  return (
    <>
      <CheckoutReturn sessionId={checkout} />
      <nav className="crumbs" aria-label="Breadcrumb"><Link href="/app/billing">Billing</Link></nav>
      <div className="ph"><div className="ph-l"><span className="eyebrow">Billing</span><h1 className="display d-m">Buy credits</h1><p className="lede">Credits pay for lookups, calls and texts. They don’t expire.</p></div></div>
      <div className="split">
        <section className="panel pad stack" style={{ gap: 20 }}>
          <div className="opts" role="group" aria-label="Pack">
            {packs.map((p) => (
              <button key={p.credits} type="button" className={"opt" + (p.credits === k ? " on" : "")} aria-pressed={p.credits === k} onClick={() => setK(p.credits)}>
                <b className="num" style={{ fontSize: 20 }}>{num(p.credits)}</b><span className="small">{money(p.dollars)}</span>
              </button>
            ))}
          </div>
          <button type="button" className="btn lime" disabled={pending} onClick={go}>Buy {num(pack.credits)} credits</button>
          <span className="small muted">{connected ? "You’ll pay on our payment partner’s secure page." : "Payments aren’t connected yet, so nothing can be charged."}</span>
        </section>
        <section className="panel"><div className="panel-h"><h2 className="h2">What one action costs</h2></div>
          {ops.length
            ? <div className="pad">{ops.map((o) => <div key={o.label} className="kv"><span>{o.label}</span><b className="num">{o.credits} {o.credits === 1 ? "credit" : "credits"}</b></div>)}</div>
            : <div className="empty"><h3 className="h2">Prices aren’t set yet</h3><span className="small">Prove and Launch is setting up what each action costs.</span><Link className="btn ghost sm" href="/app/billing">Back to billing</Link></div>}
        </section>
      </div>
      {dialog}
    </>
  );
}
