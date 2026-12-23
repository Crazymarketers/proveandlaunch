/**
 * The owner's Billing screen body (`/app/billing`). Data arrives shaped on the server; buttons call server
 * actions that check `billing.manage` again.
 */
"use client";
import type { Product } from "@/platform/identity/entitlements";
import Link from "next/link";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { useRun } from "@/components/console/useRun";
import { CheckoutReturn } from "@/components/business/CheckoutReturn";
import * as A from "../actions";
import { AiCapPanel, type AiCapView } from "./AiCapPanel";

type Inv = { id: string; number: string; date: string; amount: string; status: string; url: string | null };
const NOT_CONNECTED = "Payments aren’t connected yet, so nothing can be charged.";

/** Billing for the owner: plan, card, credit balance, a failed payment notice and recent invoices. */
export function BillingView(p: {
  checkout: string | null; connected: boolean; failed: { title: string; text: string } | null; kpis: [string, string, string][]; invoices: Inv[]; noInvoices: string;
  seats: { used: number; limit: number }; credits: string; days: string; card: string; portal: boolean;
  usage: { op: string; label: string; count: string; credits: string; money: string }[];
  /** Prove, Launch, Run and the SMS add-on: on, asked for, or off. Only the platform switches a product on; the owner can ask. */
  products?: { key: Product; name: string; plain: string; blurb: string; state: "on" | "asked" | "off" }[];
  /** The owner's monthly AI cap and this month's AI use (owner's choice 2026-12-14). */
  aiCap: AiCapView;
}) {
  const { run, pending } = useRun();
  const { ask, dialog } = useConfirm();
  const fix = () => ask({ title: "Go to the secure payment page?", description: "You’ll update the card there and come straight back. Prove and Launch never sees the card number.", verb: "Open payment page" },
    () => run(A.startCheckout({ kind: "card" }), { onOk: (r) => { if (typeof r.data?.url === "string") window.location.assign(r.data.url); } }));
  const manage = () => run(A.openPortal(), { onOk: (r) => { if (typeof r.data?.url === "string") window.location.assign(r.data.url); } });
  const full = p.seats.used >= p.seats.limit;
  return (
    <>
      <CheckoutReturn sessionId={p.checkout} />
      <div className="ph">
        <div className="ph-l"><span className="eyebrow">Account</span><h1 className="display d-m">Billing</h1><p className="lede">Your plan, seats, credits and invoices.</p></div>
        <div className="ph-r"><Link className="btn lime" href="/app/billing/plan">Change plan</Link></div>
      </div>
      {p.failed && <div className="notice alert" role="status"><span className="grow"><b>{p.failed.title}</b> {p.failed.text}</span><button type="button" className="btn sm" onClick={p.portal ? manage : fix}>Update card</button></div>}
      <div className="kpis k3">{p.kpis.map(([l, v, d]) => <div key={l} className="kpi"><span className="eyebrow">{l}</span><b>{v}</b><span className="delta">{d}</span></div>)}</div>
      <div className="split">
        <div className="stack" style={{ gap: 24 }}>
          <section className="panel"><div className="panel-h"><h2 className="h2">Invoices</h2></div>
            {p.invoices.length ? (
              <div className="tbl-wrap" style={{ border: 0 }}>
                <table className="tbl">
                  <thead><tr><th>Invoice</th><th>Date</th><th className="r">Amount</th><th>Status</th><th><span className="sr-only">Download</span></th></tr></thead>
                  <tbody>{p.invoices.map((i) => (
                    <tr key={i.id}><td className="num">{i.number}</td><td className="num">{i.date}</td><td className="r num">{i.amount}</td>
                      <td><span className={"st " + (i.status === "Paid" ? "ok" : i.status === "Void" ? "off" : "bad")}>{i.status}</span></td>
                      <td className="acts">{i.url ? <a className="btn ghost sm" href={i.url} target="_blank" rel="noopener noreferrer" aria-label={`Download invoice ${i.number} (opens in a new tab)`}>Download</a> : <span className="small muted">Not ready</span>}</td></tr>
                  ))}</tbody>
                </table>
              </div>
            ) : <div className="empty"><h3 className="h2">No invoices yet</h3><span className="small">{p.noInvoices}</span><Link className="btn ghost sm" href="/app/billing/plan">Compare plans</Link></div>}
          </section>
          <section className="panel"><div className="panel-h"><h2 className="h2">Usage this month</h2></div>
            {p.usage.length ? (
              <div className="tbl-wrap" style={{ border: 0 }} role="region" aria-label="Usage this month" tabIndex={0}>
                <table className="tbl">
                  <thead><tr><th>What</th><th className="r">Used</th><th className="r">Credits</th><th className="r">Value</th></tr></thead>
                  <tbody>{p.usage.map((u) => <tr key={u.op}><td>{u.label}</td><td className="r num">{u.count}</td><td className="r num">{u.credits}</td><td className="r num">{u.money}</td></tr>)}</tbody>
                </table>
              </div>
            ) : <div className="empty"><h3 className="h2">Nothing used yet this month</h3><span className="small">Lookups, call minutes and texts show here as your team uses them.</span><Link className="btn ghost sm" href="/app/billing/credits">See what each costs</Link></div>}
          </section>
        </div>
        <div className="stack" style={{ gap: 24 }}>
          {p.products && (
            <section className="panel" aria-labelledby="bill-prod"><div className="panel-h"><h2 className="h2" id="bill-prod">Products</h2></div>
              <div className="list">{p.products.map((x) => (
                <div className="li" key={x.key}><span className="grow"><b>{x.name} · {x.plain}</b><small>{x.blurb}</small></span>
                  {x.state === "on" ? <span className="tag ok">On</span>
                    : x.state === "asked" ? <span className="tag">Asked for</span>
                    : <button type="button" className="btn ghost sm" disabled={pending} aria-label={`Ask to add ${x.name}`}
                        onClick={() => ask({ title: `Ask to add ${x.name}?`, description: "We’ll get in touch about price and switch it on. Nothing changes until then.", verb: "Send request" },
                          () => run(A.requestProduct({ product: x.key })))}>Ask to add</button>}
                </div>
              ))}</div>
            </section>
          )}
          <section className="panel"><div className="panel-h"><h2 className="h2">Seats</h2></div>
            <div className="pad stack"><b className="num" style={{ fontSize: 26 }}>{p.seats.used} of {p.seats.limit}</b>
              <div className={"bar tall" + (full ? " alert" : "")} role="img" aria-label={`${p.seats.used} of ${p.seats.limit} seats used`}><span style={{ width: `${Math.min(100, Math.round((p.seats.used / Math.max(1, p.seats.limit)) * 100))}%` }} /></div>
              <Link className="btn ghost" href="/app/team">Manage team</Link></div>
          </section>
          <section className="panel"><div className="panel-h"><h2 className="h2">Credits</h2></div>
            <div className="pad stack"><b className="num" style={{ fontSize: 26 }}>{p.credits}</b><span className="small muted">{p.days}</span><Link className="btn ghost" href="/app/billing/credits">Buy credits</Link></div>
          </section>
          <AiCapPanel {...p.aiCap} />
          <section className="panel"><div className="panel-h"><h2 className="h2">Payment</h2></div>
            <div className="pad stack"><div className="kv"><span>Card</span><b>{p.card}</b></div>
              <button type="button" className="btn ghost" onClick={fix}>Update card</button>
              {p.portal && <button type="button" className="btn ghost" onClick={manage}>Manage billing details</button>}
              <span className="small muted">{p.connected ? "Cards are entered on our payment partner’s secure page. Prove and Launch never sees the number." : NOT_CONNECTED}</span></div>
          </section>
        </div>
      </div>
      {dialog}
    </>
  );
}
