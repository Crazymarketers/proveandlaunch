/**
 * Company settings → Payments. The owner connects the business's own Stripe account (Stripe's own sign-in and setup,
 * no key to copy) so customers pay the business directly, and sets the products the team can invoice for.
 * Stripe is named here because it's the business's own account; salespeople's screens just say "invoice".
 */
"use client";
import { useState, type FormEvent } from "react";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { useRun } from "@/components/console/useRun";
import * as A from "../actions";

/** What the Payments tab shows about the business's own Stripe account, shaped on the server. */
export type PaymentsView = {
  available: boolean;
  account: { status: "onboarding" | "ready" | "restricted" | "disconnected"; displayName: string; requirementsDue: number } | null;
  products: { id: string; name: string; description: string; amount: number; currency: string; price: string; active: boolean }[];
  month: { name: string; sent: number; paid: string; open: string }[];
  returned: boolean;
} | null;

const CURRENCIES: [string, string][] = [["usd", "USD"], ["cad", "CAD"], ["gbp", "GBP"], ["eur", "EUR"], ["aud", "AUD"]];

/** Settings → Payments: connect the business's own Stripe and manage the products the team invoices for. */
export function PaymentsTab({ data }: { data: PaymentsView }) {
  if (data === null) {
    return <section className="panel pad" style={{ maxWidth: 720 }}><p className="ferr" role="alert" style={{ margin: 0 }}>We couldn’t load your payments. Nothing was changed. Reload the page to try again.</p></section>;
  }
  return (
    <div className="stack" style={{ gap: 20, maxWidth: 720 }}>
      <Connection data={data} />
      <Products data={data} />
      {data.month.length > 0 && (
        <section className="panel" aria-labelledby="pay-month">
          <div className="panel-h"><h2 className="h2" id="pay-month">Invoices this month</h2></div>
          <div className="list">
            {data.month.map((m) => <div className="li" key={m.name}><span className="grow"><b>{m.name}</b><small>{m.sent} sent · {m.paid} paid · {m.open} waiting</small></span></div>)}
          </div>
        </section>
      )}
    </div>
  );
}

function Connection({ data }: { data: NonNullable<PaymentsView> }) {
  const { run, fire, pending } = useRun();
  const { ask, dialog } = useConfirm();
  const [err, setErr] = useState<string | null>(null);
  const a = data.account;
  const status = a?.status ?? "none";
  const state = status === "ready" ? <span className="tag ok">Connected · ready to take payments</span>
    : status === "restricted" ? <span className="tag alert">Stripe needs more details</span>
    : status === "onboarding" ? <span className="tag">Setting up</span>
    : <span className="tag alert">Not connected</span>;

  const go = () => { setErr(null); return run(A.connectStripe(), { onOk: (r) => { const url = String(r.data?.url ?? ""); if (url.startsWith("https://")) window.location.assign(url); }, onFail: (r) => setErr(r.error) }); };
  const disconnect = () => ask({ title: "Disconnect Stripe?", danger: true, verb: "Disconnect",
    description: "Your team can’t send new invoices until you connect again. Invoices already sent can still be paid. Your Stripe account, its money and payouts stay yours and aren’t touched." },
    () => run(A.disconnectStripe()));

  return (
    <section className="panel" aria-labelledby="pay-conn">
      <div className="panel-h" style={{ flexWrap: "wrap", gap: 8 }}>
        <div className="stack s4"><h2 className="h2" id="pay-conn">Payments · Stripe</h2>
          <span className="small muted">Your own Stripe account. Customers pay your business directly; Stripe’s normal fees apply and Prove and Launch takes nothing.</span></div>
        <span role="status">{state}</span>
      </div>
      <div className="list">
        {a && a.status !== "disconnected" && a.displayName && <div className="li"><span className="grow"><b>Account</b><small>{a.displayName}</small></span></div>}
        {status === "restricted" && <div className="li"><span className="grow"><b>What’s missing</b><small>{a!.requirementsDue ? `${a!.requirementsDue} detail${a!.requirementsDue === 1 ? "" : "s"} for Stripe to check` : "Stripe is checking your details"}. Your team can’t invoice until it’s done.</small></span></div>}
        {status === "ready" && <div className="li"><span className="grow"><b>Your team</b><small>Salespeople can send invoices from a lead, even during a call. Refunds and payouts are in your Stripe dashboard.</small></span></div>}
      </div>
      <div className="pad stack" style={{ gap: 12 }}>
        {!data.available && <p className="notice alert" role="note" style={{ margin: 0 }}>Payments aren’t switched on for Prove and Launch yet. You’ll be able to connect here soon.</p>}
        {data.returned && status === "onboarding" && <p className="notice" role="note" style={{ margin: 0 }}>Stripe hasn’t finished checking yet. Continue setup, or check again in a minute.</p>}
        {err && <p className="ferr" role="alert" style={{ margin: 0 }}>{err}</p>}
        <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
          {status !== "ready" && (
            <button type="button" className="btn lime" disabled={pending || !data.available} aria-busy={pending} onClick={go}>
              {pending ? "Opening Stripe…" : status === "none" || status === "disconnected" ? "Connect Stripe" : "Continue setup in Stripe"}
            </button>
          )}
          {(status === "onboarding" || status === "restricted") && <button type="button" className="btn ghost" disabled={pending} onClick={() => fire(A.checkStripe())}>Check again</button>}
          {a && a.status !== "disconnected" && <button type="button" className="btn danger" disabled={pending} onClick={disconnect}>Disconnect</button>}
        </div>
        {(status === "none" || status === "disconnected") && <p className="small muted" style={{ margin: 0 }}>You’ll sign in to Stripe, or create an account, and confirm your business details there. It takes a few minutes. No keys to copy.</p>}
      </div>
      {dialog}
    </section>
  );
}

type Draft = { id?: string; name: string; description: string; amount: string; currency: string };
const EMPTY: Draft = { name: "", description: "", amount: "", currency: "usd" };

function Products({ data }: { data: NonNullable<PaymentsView> }) {
  const { run, fire, pending } = useRun();
  const [d, setD] = useState<Draft | null>(null);
  const [err, setErr] = useState<{ field?: string; msg: string } | null>(null);
  const active = data.products.filter((p) => p.active), archived = data.products.filter((p) => !p.active);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!d) return;
    setErr(null);
    if (!d.name.trim()) { setErr({ field: "name", msg: "Give the product a name." }); return; }
    const amount = Number(d.amount.replace(/[, ]/g, ""));
    if (!d.amount.trim() || !Number.isFinite(amount)) { setErr({ field: "amount", msg: "Enter the price, like 499 or 49.50." }); return; }
    if (amount < 0.5) { setErr({ field: "amount", msg: "The price must be at least 0.50." }); return; }
    await run(A.saveProduct({ id: d.id, name: d.name.trim(), description: d.description.trim(), amount, currency: d.currency }), {
      onOk: () => setD(null), onFail: (r) => setErr({ field: r.field, msg: r.error }) });
  }
  const fe = (f: string) => (err?.field === f ? err.msg : null);

  return (
    <section className="panel" aria-labelledby="pay-prod">
      <div className="panel-h" style={{ flexWrap: "wrap", gap: 8 }}>
        <div className="stack s4"><h2 className="h2" id="pay-prod">Products</h2><span className="small muted">What your team can invoice for. They pick from this list, so prices stay as you set them.</span></div>
        {!d && <button type="button" className="btn sm" onClick={() => { setD(EMPTY); setErr(null); }}>Add a product</button>}
      </div>
      {d && (
        <form className="pad stack" style={{ gap: 12 }} onSubmit={submit} noValidate aria-label={d.id ? "Edit product" : "Add a product"}>
          <div className="field">
            <label htmlFor="pp-n">Name</label>
            <input id="pp-n" className={"input" + (fe("name") ? " err" : "")} value={d.name} maxLength={120} onChange={(e) => setD({ ...d, name: e.target.value })} aria-invalid={!!fe("name")} aria-describedby={fe("name") ? "pp-n-e" : undefined} autoFocus />
            {fe("name") && <p className="ferr" id="pp-n-e" role="alert">{fe("name")}</p>}
          </div>
          <div className="split even">
            <div className="field">
              <label htmlFor="pp-a">Price</label>
              <input id="pp-a" className={"input" + (fe("amount") ? " err" : "")} inputMode="decimal" value={d.amount} onChange={(e) => setD({ ...d, amount: e.target.value })} placeholder="499.00" aria-invalid={!!fe("amount")} aria-describedby={fe("amount") ? "pp-a-e" : undefined} />
              {fe("amount") && <p className="ferr" id="pp-a-e" role="alert">{fe("amount")}</p>}
            </div>
            <div className="field">
              <label htmlFor="pp-c">Currency</label>
              <select id="pp-c" className="select" value={d.currency} onChange={(e) => setD({ ...d, currency: e.target.value })}>{CURRENCIES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
            </div>
          </div>
          <div className="field">
            <label htmlFor="pp-d">Description (optional)</label>
            <input id="pp-d" className="input" value={d.description} maxLength={500} onChange={(e) => setD({ ...d, description: e.target.value })} placeholder="Shown on the invoice" />
          </div>
          {err && !err.field && <p className="ferr" role="alert">{err.msg}</p>}
          <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            <button type="submit" className="btn lime" disabled={pending} aria-busy={pending}>{pending ? "Saving…" : d.id ? "Save product" : "Add product"}</button>
            <button type="button" className="btn ghost" onClick={() => { setD(null); setErr(null); }}>Cancel</button>
          </div>
        </form>
      )}
      {active.length === 0 && !d ? (
        <div className="pad"><p className="small" style={{ margin: 0 }}>No products yet. Add what you sell so your team can send invoices.</p></div>
      ) : (
        <div className="list">
          {active.map((p) => (
            <div className="li" key={p.id}>
              <span className="grow"><b>{p.name}</b><small>{p.price}{p.description ? ` · ${p.description}` : ""}</small></span>
              <button type="button" className="btn ghost sm" onClick={() => { setD({ id: p.id, name: p.name, description: p.description, amount: String(p.amount), currency: p.currency }); setErr(null); }} aria-label={`Edit ${p.name}`}>Edit</button>
              <button type="button" className="btn ghost sm" disabled={pending} onClick={() => fire(A.setProductActive({ id: p.id, active: false }))} aria-label={`Archive ${p.name}`}>Archive</button>
            </div>
          ))}
        </div>
      )}
      {archived.length > 0 && (
        <details className="pad"><summary className="small">Archived ({archived.length})</summary>
          <div className="list">{archived.map((p) => (
            <div className="li" key={p.id}><span className="grow"><b>{p.name}</b><small>{p.price}</small></span>
              <button type="button" className="btn ghost sm" disabled={pending} onClick={() => fire(A.setProductActive({ id: p.id, active: true }))} aria-label={`Bring back ${p.name}`}>Bring back</button></div>
          ))}</div>
        </details>
      )}
    </section>
  );
}
