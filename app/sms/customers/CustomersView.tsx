/**
 * A reseller's Customers page (client). Shows the sign-up link, each customer's credits, use and what they owe, and
 * the dialogs to move units, take them back, record a payment and set what a customer may owe; and (0121) the price
 * each customer pays per country and network, what the reseller earned from it, and how customers reach it. Amounts typed here are
 * only a request: the server checks the customer is this reseller's, the balance, the limits and the authenticator
 * code, and the database moves both ledger lines together.
 */
"use client";
import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import { FormDialog, type FormError } from "@/components/console/FormDialog";
import { PartSwitches } from "@/components/parts/PartSwitches";
import { partList, partOn, type PartKey } from "@/platform/identity/parts";
import type { ResellerPage, ResellerPricing } from "@/products/messaging/messaging";
import { moveCredits, removeResellerPrice, saveResellerPrice, setCustomerLimit, setCustomerParts, setCustomersTopUp, setResellerContact, settleOwed } from "../actions";
import { n } from "../format";

type Customer = ResellerPage["customers"][number];
type Dialog = { kind: "give" | "take_back" | "paid" | "limit"; c: Customer } | { kind: "price"; line: ResellerPricing["lines"][number] | null } | { kind: "contact" } | { kind: "parts"; id: string | null; name: string } | null;
type CustomerDialog = Extract<NonNullable<Dialog>, { c: Customer }>;
const KIND: Record<string, string> = { give: "Moved to", on_credit: "Moved on credit to", take_back: "Taken back from", paid: "Payment recorded from" };
const day = (d: Date | string) => new Date(d).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
const whole = (v: string) => v.replace(/[^0-9]/g, "");

/** Renders the page. */
export function CustomersView({ p, pricing, space }: { p: ResellerPage; pricing: ResellerPricing; space: string }) {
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

      <section className="panel" aria-labelledby="pr-h">
        <div className="panel-h"><h2 className="h2" id="pr-h">Customer prices</h2>
          <button type="button" className="btn ghost sm" disabled={!p.me.active} onClick={() => setOpen({ kind: "price", line: null })}>Add price</button></div>
        <div className="pad small">You earn the difference between what a customer pays and what you pay, paid into your wallet within a few minutes of each text.
          Earned this month: <b className="num">{credits(pricing.earnings.thisMonth)}</b> credits · today: <span className="num">{credits(pricing.earnings.today)}</span> · waiting to be paid: <span className="num">{credits(pricing.earnings.waiting)}</span></div>
        {pricing.lines.length ? <div className="tbl-wrap" role="region" aria-label="Customer prices" tabIndex={0}><table className="tbl"><thead><tr>
          <th>For</th><th>Where</th><th className="r">Your markup</th><th className="r wide-only">You pay</th><th className="r">They pay</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>
          {pricing.lines.map((l) => <tr key={l.id}>
            <td className="small"><b>{l.customer}</b></td>
            <td className="small">{l.country} · {l.network === "*" ? "all networks" : l.network.toUpperCase()}</td>
            <td className="r num">{markup(l.markupPct, l.markupCredits)}</td>
            <td className="r num wide-only">{l.yourPrice === null ? "No price" : credits(l.yourPrice)}</td>
            <td className="r num">{l.customerPays === null ? "—" : credits(l.customerPays)}</td>
            <td className="acts"><span className="row" style={{ gap: 8, justifyContent: "flex-end" }}>
              <button type="button" className="btn ghost sm" disabled={!p.me.active} onClick={() => setOpen({ kind: "price", line: l })}>Change</button>
              <button type="button" className="btn ghost sm" onClick={() => fire(removeResellerPrice({ id: l.id }))}>Remove</button></span></td></tr>)}
        </tbody></table></div>
          : <div className="pad small muted">No prices yet: your customers pay what you pay. Add a markup for all customers or for one.</div>}
        <div className="pad small muted">A markup applies to every kind of text; the prices shown are for one marketing text part. A line for one customer beats the line for all customers.</div>
      </section>

      <section className="panel" aria-labelledby="ws-h">
        <div className="panel-h"><h2 className="h2" id="ws-h">What customers see</h2></div>
        <div className="pad small">Switch off what you don’t offer. You can only pass on what you have yourself. Their billing, settings and support always stay open.</div>
        {p.parts.offered.length ? <div className="list">
          {[{ id: null, name: "All customers", off: p.parts.off.all }, ...p.customers.map((c) => ({ id: c.tenantId, name: c.name, off: p.parts.off.one[c.tenantId] ?? [] }))].map((r) => (
            <div className="li" key={r.id ?? "all"}><span className="grow">
              <b className="small">{r.name} {r.off.length ? <span className="st warn">{r.off.length} off</span> : <span className="st ok">{r.id && p.parts.off.all.length ? "Same as all customers" : "All on"}</span>}</b>
              {r.off.length > 0 && <small>Off{r.id ? " for them" : ""}: {partList(r.off)}</small>}</span>
              <button type="button" className="btn ghost sm" disabled={!p.me.active} aria-label={`Change what ${r.id ? r.name : "all customers"} ${r.id ? "sees" : "see"}`} onClick={() => setOpen({ kind: "parts", id: r.id, name: r.name })}>Change</button></div>))}
        </div> : <div className="pad small muted">Nothing is switched on for your own business right now, so there is nothing to pass on. Contact us.</div>}
      </section>

      <section className="panel" aria-labelledby="ct-h">
        <div className="panel-h"><h2 className="h2" id="ct-h">How customers reach you</h2>
          <button type="button" className="btn ghost sm" onClick={() => setOpen({ kind: "contact" })}>Change contact</button></div>
        <div className="pad small">{pricing.contact.email || pricing.contact.phone
          ? <>Customers see <b>{[pricing.contact.email, pricing.contact.phone].filter(Boolean).join(" · ")}</b> on their Wallet and Support pages.</>
          : "Add an email or phone so customers know how to buy credits from you and ask for help."}
          {" "}Your app name and logo from Company settings → Branding also show in your customers’ SMS area.</div>
      </section>

      {p.link && <p className="small muted">Your sign-up link: <span className="num">{p.link}</span></p>}

      {open && (open.kind === "give" || open.kind === "take_back") && <Move d={open} me={p.me} balance={p.balance} onClose={() => setOpen(null)}
        submit={(v) => runForm(run, moveCredits(v), () => setOpen(null))} />}
      {open?.kind === "paid" && <Paid c={open.c} onClose={() => setOpen(null)} submit={(v) => runForm(run, settleOwed(v), () => setOpen(null))} />}
      {open?.kind === "limit" && <Limit c={open.c} ceiling={p.me.maxOwedCredits} onClose={() => setOpen(null)} submit={(v) => runForm(run, setCustomerLimit(v), () => setOpen(null))} />}
      {open?.kind === "price" && <Price line={open.line} pricing={pricing} onClose={() => setOpen(null)} submit={(v) => runForm(run, saveResellerPrice(v), () => setOpen(null))} />}
      {open?.kind === "parts" && <Parts d={open} parts={p.parts} onClose={() => setOpen(null)} submit={(off) => runForm(run, setCustomerParts({ customerTenantId: open.id, off }), () => setOpen(null))} />}
      {open?.kind === "contact" && <Contact now={pricing.contact} onClose={() => setOpen(null)} submit={(v) => runForm(run, setResellerContact(v), () => setOpen(null))} />}
    </div>
  );
}

/** Runs an SMS action from a dialog: a toast and a refresh on success, or the error on the dialog's field. */
async function runForm(run: ReturnType<typeof useRun>["run"], p: Promise<{ ok: true; message: string } | { ok: false; error: string; field?: string }>, done: () => void): Promise<FormError> {
  let field: string | undefined;
  const error = await run(p, { onOk: done, onFail: (r) => { field = r.field; } });
  return error ? { error, field } : undefined;
}

function Move({ d, me, balance, onClose, submit }: { d: CustomerDialog; me: ResellerPage["me"]; balance: number; onClose: () => void; submit: (v: unknown) => Promise<FormError> }) {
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

const credits = (v: number) => v.toLocaleString("en-GB", { maximumFractionDigits: 4 });
const markup = (pct: number, cr: number) => [pct ? `+${pct}%` : "", cr ? `+${credits(cr)} cr` : ""].filter(Boolean).join(" ");
const decimal = (v: string) => v.replace(/[^0-9.]/g, "").replace(/(\..*)\./g, "$1");

function Price({ line, pricing, onClose, submit }: { line: ResellerPricing["lines"][number] | null; pricing: ResellerPricing; onClose: () => void; submit: (v: unknown) => Promise<FormError> }) {
  const [customer, setCustomer] = useState(line?.customerTenantId ?? "");
  const [country, setCountry] = useState(line?.country ?? "NG");
  const [network, setNetwork] = useState(line?.network ?? "*");
  const [pct, setPct] = useState(line ? String(line.markupPct) : "");
  const [cr, setCr] = useState(line ? String(line.markupCredits) : "");
  const nets = pricing.networks[country] ?? [];
  return (
    <FormDialog eyebrow="Customer prices" title={line ? "Change price" : "Add price"} verb="Save price" onClose={onClose}
      onSubmit={() => submit({ customerTenantId: customer || null, country: country.trim().toUpperCase(), network, markupPct: Number(pct || 0), markupCredits: Number(cr || 0) })}>
      <p className="small">Your customer pays what you pay for a text part, plus this. You keep the difference.</p>
      <div className="field"><label htmlFor="pr-c">For</label>
        <select id="pr-c" name="customerTenantId" className="input" value={customer} disabled={!!line} onChange={(e) => setCustomer(e.target.value)}>
          <option value="">All customers</option>{pricing.customers.map((c) => <option key={c.tenantId} value={c.tenantId}>{c.name}</option>)}</select></div>
      <div className="field"><label htmlFor="pr-k">Country (2 letters)</label>
        <input id="pr-k" name="country" className="input num" maxLength={2} disabled={!!line} value={country} onChange={(e) => { setCountry(e.target.value.toUpperCase().replace(/[^A-Z]/g, "")); setNetwork("*"); }} /></div>
      <div className="field"><label htmlFor="pr-n">Network</label>
        <select id="pr-n" name="network" className="input" value={network} disabled={!!line} onChange={(e) => setNetwork(e.target.value)}>
          <option value="*">All networks</option>{nets.map((x) => <option key={x} value={x}>{x.toUpperCase()}</option>)}</select></div>
      <div className="field"><label htmlFor="pr-p">Markup (%)</label><input id="pr-p" name="markupPct" className="input num" inputMode="decimal" placeholder="20" autoFocus value={pct} onChange={(e) => setPct(decimal(e.target.value))} /></div>
      <div className="field"><label htmlFor="pr-a">Plus credits per part</label><input id="pr-a" name="markupCredits" className="input num" inputMode="decimal" placeholder="0.5" value={cr} onChange={(e) => setCr(decimal(e.target.value))} /></div>
    </FormDialog>
  );
}

function Contact({ now, onClose, submit }: { now: ResellerPricing["contact"]; onClose: () => void; submit: (v: unknown) => Promise<FormError> }) {
  const [email, setEmail] = useState(now.email ?? "");
  const [phone, setPhone] = useState(now.phone ?? "");
  return (
    <FormDialog eyebrow="Customers" title="How customers reach you" verb="Save contact" onClose={onClose} onSubmit={() => submit({ email: email.trim(), phone: phone.trim() })}>
      <p className="small">Shown to your customers so they can buy credits from you and ask for help. Leave a box empty to hide it.</p>
      <div className="field"><label htmlFor="ct-e">Email</label><input id="ct-e" name="email" type="email" className="input" maxLength={200} autoFocus placeholder="help@yourcompany.com" value={email} onChange={(e) => setEmail(e.target.value)} /></div>
      <div className="field"><label htmlFor="ct-p">Phone</label><input id="ct-p" name="phone" type="tel" className="input" maxLength={21} placeholder="+234 803 000 0000" value={phone} onChange={(e) => setPhone(e.target.value)} /></div>
    </FormDialog>
  );
}

function Parts({ d, parts, onClose, submit }: { d: { id: string | null; name: string }; parts: ResellerPage["parts"]; onClose: () => void; submit: (off: PartKey[]) => Promise<FormError> }) {
  const [off, setOff] = useState<PartKey[]>((d.id ? parts.off.one[d.id] : parts.off.all) ?? []);
  // For one customer, what is off for everyone can't be switched on here, so it isn't offered.
  const offered = d.id ? parts.offered.filter((k) => partOn(parts.off.all, k)) : parts.offered;
  return (
    <FormDialog eyebrow="What customers see" title={d.name} verb="Save switches" wide onClose={onClose} onSubmit={() => submit(off)}>
      <p className="small">Ticked parts are on, if their plan includes them. {d.id ? "Parts you switched off for all customers aren’t listed." : "This applies to every customer, including new ones."} Changes apply on their next page, and sending stops at once.</p>
      <PartSwitches id="cp" offered={offered} off={off} onChange={setOff} />
    </FormDialog>
  );
}
