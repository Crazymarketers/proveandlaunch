/**
 * A reseller's Customers page (client). Shows the sign-up link, each customer's credits, use and what they owe, and
 * the dialogs to move units, take them back, record a payment and set what a customer may owe. Amounts typed here are
 * only a request: the server checks the customer is this reseller's, the balance, the limits and the authenticator
 * code, and the database moves both ledger lines together.
 */
"use client";
import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import { FormDialog, type FormError } from "@/components/console/FormDialog";
import type { ResellerPage } from "@/modules/messaging";
import { moveCredits, setCustomerLimit, setCustomersTopUp, settleOwed } from "../actions";
import { n } from "../format";

type Customer = ResellerPage["customers"][number];
type Dialog = { kind: "give" | "take_back" | "paid" | "limit"; c: Customer } | null;
const KIND: Record<string, string> = { give: "Moved to", on_credit: "Moved on credit to", take_back: "Taken back from", paid: "Payment recorded from" };
const day = (d: Date | string) => new Date(d).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
const whole = (v: string) => v.replace(/[^0-9]/g, "");

/** Renders the page. */
export function CustomersView({ p, space }: { p: ResellerPage; space: string }) {
  const { run, fire } = useRun();
  const [open, setOpen] = useState<Dialog>(null);
  const [copied, setCopied] = useState(false);
  if (!p.me.isReseller) {
    return (
      <div className="stack s28">
        <div className="ph"><div className="ph-l"><span className="eyebrow">{space}</span><h1 className="display d-m">Customers</h1></div></div>
        <section className="panel empty"><h2 className="h2">Sell SMS to your own customers</h2>
          <span className="small">Resellers get a sign-up link for their customers, move credits to them from their own wallet, and can let trusted customers buy on credit. Ask us to make your business a reseller.</span></section>
      </div>
    );
  }
  const owed = p.customers.reduce((s, c) => s + c.owedCredits, 0);
  const copy = async () => { if (p.link) { await navigator.clipboard.writeText(p.link); setCopied(true); setTimeout(() => setCopied(false), 2000); } };
  return (
    <div className="stack s28">
      <div className="ph"><div className="ph-l"><span className="eyebrow">{space}</span><h1 className="display d-m">Customers</h1>
        <p className="lede">Businesses that buy SMS credits from you. Move credits to them from your wallet.</p></div>
        {p.link && <div className="ph-r"><button type="button" className="btn lime" onClick={copy}>{copied ? "Link copied" : "Copy sign-up link"}</button></div>}</div>

      {!p.me.active && <div className="notice alert" role="status"><b>Your reseller account is switched off.</b> You can see your customers, but not move credits or take new ones. Contact us.</div>}

      <div className="kpis k4">
        <div className="kpi"><span className="eyebrow">Your credits</span><b>{n(p.balance)}</b><span className="delta">to move to customers</span></div>
        <div className="kpi"><span className="eyebrow">Customers</span><b>{n(p.customers.length)}</b><span className="delta">of {n(p.me.maxCustomers)} you may have</span></div>
        <div className="kpi"><span className="eyebrow">Owed to you</span><b>{n(owed)}</b><span className="delta">credits given on credit</span></div>
        <div className="kpi"><span className="eyebrow">Their credits</span><b>{n(p.customers.reduce((s, c) => s + c.balance, 0))}</b><span className="delta">{n(p.customers.reduce((s, c) => s + c.used30d, 0))} used in 30 days</span></div>
      </div>

      <section className="panel" aria-labelledby="cu-h">
        <div className="panel-h"><h2 className="h2" id="cu-h">Your customers</h2>
          <label className="check small"><input type="checkbox" checked={p.me.customersTopUp} onChange={(e) => fire(setCustomersTopUp({ on: e.target.checked }))} /> Customers may also top up on their own</label></div>
        {p.customers.length ? <div className="tbl-wrap" role="region" aria-label="Your customers" tabIndex={0}><table className="tbl"><thead><tr>
          <th>Business</th><th className="r">Credits</th><th className="r wide-only">Used, 30 days</th><th className="r">Owes you</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>
          {p.customers.map((c) => <tr key={c.tenantId}>
            <td className="small"><b>{c.name}</b><small>Joined {day(c.joinedAt)}{c.owedLimit ? ` · may owe up to ${n(c.owedLimit)}` : ""}</small></td>
            <td className="r num">{n(c.balance)}</td><td className="r num wide-only">{n(c.used30d)}</td><td className="r num">{c.owedCredits ? n(c.owedCredits) : "—"}</td>
            <td className="acts"><span className="row" style={{ gap: 8, flexWrap: "wrap", justifyContent: "flex-end" }}>
              <button type="button" className="btn lime sm" disabled={!p.me.active} onClick={() => setOpen({ kind: "give", c })}>Move credits</button>
              {c.givenCredits > 0 && <button type="button" className="btn ghost sm" disabled={!p.me.active} onClick={() => setOpen({ kind: "take_back", c })}>Take back</button>}
              {c.owedCredits > 0 && <button type="button" className="btn ghost sm" onClick={() => setOpen({ kind: "paid", c })}>Record payment</button>}
              {p.me.maxOwedCredits > 0 && <button type="button" className="btn ghost sm" onClick={() => setOpen({ kind: "limit", c })}>Credit limit</button>}
            </span></td></tr>)}
        </tbody></table></div> : <section className="pad empty"><span className="small">No customers yet. Send your sign-up link to the businesses you sell to: when they sign up with it, they show here.</span>
          {p.link && <span className="small num">{p.link}</span>}
          {p.link && <button type="button" className="btn ghost" onClick={copy}>{copied ? "Link copied" : "Copy sign-up link"}</button>}</section>}
      </section>

      <section className="panel" aria-labelledby="mv-h"><div className="panel-h"><h2 className="h2" id="mv-h">Recent moves</h2></div>
        {p.moves.length ? <div className="list">{p.moves.map((m) => <div className="li" key={m.id}><span className="grow">
          <b className="small">{KIND[m.kind]} {m.customer}</b><small>{day(m.at)} · {m.reason}</small></span>
          <span className="num">{m.kind === "paid" ? `${n(m.credits)} paid` : `${m.credits > 0 ? "+" : ""}${n(m.credits)}`}</span></div>)}</div>
          : <div className="pad small muted">Credits you move, take back or are paid for show here.</div>}
      </section>

      {p.link && <p className="small muted">Your sign-up link: <span className="num">{p.link}</span></p>}

      {open && (open.kind === "give" || open.kind === "take_back") && <Move d={open} me={p.me} balance={p.balance} onClose={() => setOpen(null)}
        submit={(v) => runForm(run, moveCredits(v), () => setOpen(null))} />}
      {open?.kind === "paid" && <Paid c={open.c} onClose={() => setOpen(null)} submit={(v) => runForm(run, settleOwed(v), () => setOpen(null))} />}
      {open?.kind === "limit" && <Limit c={open.c} ceiling={p.me.maxOwedCredits} onClose={() => setOpen(null)} submit={(v) => runForm(run, setCustomerLimit(v), () => setOpen(null))} />}
    </div>
  );
}

/** Runs an SMS action from a dialog: a toast and a refresh on success, or the error on the dialog's field. */
async function runForm(run: ReturnType<typeof useRun>["run"], p: Promise<{ ok: true; message: string } | { ok: false; error: string; field?: string }>, done: () => void): Promise<FormError> {
  let field: string | undefined;
  const error = await run(p, { onOk: done, onFail: (r) => { field = r.field; } });
  return error ? { error, field } : undefined;
}

function Move({ d, me, balance, onClose, submit }: { d: NonNullable<Dialog>; me: ResellerPage["me"]; balance: number; onClose: () => void; submit: (v: unknown) => Promise<FormError> }) {
  const give = d.kind === "give";
  const [credits, setCredits] = useState("");
  const [onCredit, setOnCredit] = useState(false);
  const [reason, setReason] = useState("");
  const [code, setCode] = useState("");
  const room = Math.max(0, Math.min(d.c.owedLimit, me.maxOwedCredits) - d.c.owedCredits);
  const most = give ? balance : Math.min(d.c.givenCredits, d.c.balance);
  return (
    <FormDialog eyebrow={d.c.name} title={give ? "Move credits" : "Take back credits"} verb={give ? "Move credits" : "Take back credits"} danger={!give} onClose={onClose}
      onSubmit={() => !credits ? Promise.resolve({ error: "Enter how many credits, like 5000.", field: "credits" })
        : !/^\d{6}$/.test(code) ? Promise.resolve({ error: "Enter the 6-digit code your authenticator app shows now.", field: "code" })
        : submit({ customerTenantId: d.c.tenantId, direction: give ? "give" : "take_back", credits: Number(credits), onCredit: give && onCredit, reason: reason.trim(), code })}>
      <p className="small">{give ? `They have ${n(d.c.balance)} credits. You have ${n(balance)} to move.` : `You can take back up to ${n(most)}: credits you moved to them that they haven’t used. Credits they bought themselves stay theirs.`}</p>
      <div className="field"><label htmlFor="mv-c">Credits</label><input id="mv-c" name="credits" className="input num" inputMode="numeric" autoFocus value={credits} onChange={(e) => setCredits(whole(e.target.value))} /></div>
      {give && room > 0 && <label className="check small"><input type="checkbox" checked={onCredit} onChange={(e) => setOnCredit(e.target.checked)} /> On credit: they pay you later (up to {n(room)} more)</label>}
      <div className="field"><label htmlFor="mv-r">Note for your records</label><input id="mv-r" name="reason" className="input" maxLength={200} placeholder="Paid by transfer 12 Dec" value={reason} onChange={(e) => setReason(e.target.value)} /></div>
      <div className="field"><label htmlFor="mv-a">Code from your authenticator app</label>
        <input id="mv-a" name="code" className="input num" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(whole(e.target.value))} /></div>
    </FormDialog>
  );
}

function Paid({ c, onClose, submit }: { c: Customer; onClose: () => void; submit: (v: unknown) => Promise<FormError> }) {
  const [credits, setCredits] = useState(String(c.owedCredits));
  const [reason, setReason] = useState("");
  return (
    <FormDialog eyebrow={c.name} title="Record a payment" verb="Record payment" onClose={onClose}
      onSubmit={() => submit({ customerTenantId: c.tenantId, credits: Number(credits || 0), reason: reason.trim() })}>
      <p className="small">They owe you {n(c.owedCredits)} credits. Recording a payment lowers that; no credits move.</p>
      <div className="field"><label htmlFor="pd-c">Credits paid for</label><input id="pd-c" name="credits" className="input num" inputMode="numeric" autoFocus value={credits} onChange={(e) => setCredits(whole(e.target.value))} /></div>
      <div className="field"><label htmlFor="pd-r">Note for your records</label><input id="pd-r" name="reason" className="input" maxLength={200} placeholder="Bank transfer 14 Dec" value={reason} onChange={(e) => setReason(e.target.value)} /></div>
    </FormDialog>
  );
}

function Limit({ c, ceiling, onClose, submit }: { c: Customer; ceiling: number; onClose: () => void; submit: (v: unknown) => Promise<FormError> }) {
  const [limit, setLimit] = useState(String(c.owedLimit));
  return (
    <FormDialog eyebrow={c.name} title="Credit limit" verb="Save limit" onClose={onClose}
      onSubmit={() => submit({ customerTenantId: c.tenantId, limit: Number(limit || 0) })}>
      <p className="small">The most this customer may owe you for credits given on credit. Up to {n(ceiling)}; 0 means they always pay first.</p>
      <div className="field"><label htmlFor="lm-l">May owe up to (credits)</label><input id="lm-l" name="limit" className="input num" inputMode="numeric" autoFocus value={limit} onChange={(e) => setLimit(whole(e.target.value))} /></div>
    </FormDialog>
  );
}
