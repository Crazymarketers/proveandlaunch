/**
 * The lead page's invoice panel. The rep picks the business's products, checks the email address and sends; the
 * customer gets an email with a page to pay by card or bank, and the rep can copy the pay link to share on the call.
 * Paid, failed and void invoices update here and in History.
 */
"use client";
import Link from "next/link";
import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { useRun } from "@/components/console/useRun";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { useToast } from "@/components/ui/Toast";
import { sendInvoice, voidInvoice } from "../../actions";

/** What the invoice panel needs for one lead, shaped on the server. */
export type InvoiceData = {
  state: "ready" | "not_connected" | "setting_up" | "no_products";
  products: { id: string; name: string; price: string; unitCents: number; currency: string }[];
  invoices: { id: string; number: string | null; amount: string; status: string; statusLabel: string; payUrl: string | null; pdfUrl: string | null; sent: string; canVoid: boolean; lines: string; problem: string | null }[];
  blocked: string | null;
  email: string | null;
} | null;

const DUE: [number, string][] = [[1, "Tomorrow"], [7, "In 7 days"], [14, "In 14 days"], [30, "In 30 days"]];
type Line = { productId: string; quantity: string };

/** Send and void invoices from a lead through the business's own Stripe. */
export function InvoicePanel({ leadId, name, data, isOwner }: { leadId: string; name: string; data: InvoiceData; isOwner: boolean }) {
  const { run, pending } = useRun();
  const { ask, dialog } = useConfirm();
  const toast = useToast();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [lines, setLines] = useState<Line[]>([]);
  const [email, setEmail] = useState(data?.email ?? "");
  const [due, setDue] = useState(14);
  const [note, setNote] = useState("");
  const [err, setErr] = useState<{ field?: string; msg: string } | null>(null);

  if (!data) {
    return (
      <section className="card" aria-labelledby="c-inv" id="c-invoice" style={{ scrollMarginTop: 80 }}>
        <h2 id="c-inv">Invoices</h2>
        <p className="ferr" role="alert" style={{ margin: 0 }}>We couldn’t load invoices. Nothing was changed.</p>
        <button type="button" className="btn ghost sm" style={{ alignSelf: "flex-start" }} onClick={() => router.refresh()}>Try again</button>
      </section>
    );
  }

  const byId = new Map(data.products.map((p) => [p.id, p]));
  const start = () => { setLines([{ productId: data.products[0]?.id ?? "", quantity: "1" }]); setEmail(data.email ?? ""); setNote(""); setDue(14); setErr(null); setOpen(true); };
  const total = lines.reduce((t, l) => t + (byId.get(l.productId)?.unitCents ?? 0) * (Number(l.quantity) || 0), 0);
  const currency = byId.get(lines[0]?.productId ?? "")?.currency ?? "usd";
  const fmt = (cents: number) => new Intl.NumberFormat("en-US", { style: "currency", currency: currency.toUpperCase() }).format(cents / 100);
  const fe = (f: string) => (err?.field === f ? err.msg : null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) { setErr({ field: "customerEmail", msg: "Enter the email address the invoice should go to." }); return; }
    const items = lines.map((l) => ({ productId: l.productId, quantity: Number(l.quantity) }));
    if (items.some((i) => !i.productId)) { setErr({ field: "items", msg: "Pick a product on every line." }); return; }
    if (items.some((i) => !Number.isInteger(i.quantity) || i.quantity < 1 || i.quantity > 999)) { setErr({ field: "items", msg: "Quantities are whole numbers from 1 to 999." }); return; }
    await run(sendInvoice({ leadId, email: email.trim(), items, dueDays: due, note: note.trim() || undefined }), {
      onOk: () => setOpen(false), onFail: (r) => setErr({ field: r.field, msg: r.error }) });
  }
  const copy = async (url: string) => {
    try { await navigator.clipboard.writeText(url); toast("Pay link copied. Paste it in a text or chat."); }
    catch { toast("Couldn’t copy. Open the invoice and copy the address from your browser."); }
  };
  const voidIt = (i: NonNullable<InvoiceData>["invoices"][number]) => ask({ title: `Void the ${i.amount} invoice to ${name}?`, danger: true, verb: "Void invoice",
    description: "They won’t be able to pay it any more. This can’t be undone; send a new invoice if you need to." }, () => run(voidInvoice({ invoiceId: i.id })));

  const unavailable = data.state === "not_connected" ? { title: "Invoices aren’t set up yet", body: isOwner ? "Connect your payments account in Company settings to send invoices from here." : "Ask your owner to connect payments in Company settings." }
    : data.state === "setting_up" ? { title: "Payments are still being set up", body: isOwner ? "Finish the setup in Company settings → Payments." : "Your owner is finishing the setup. Invoices open here when it’s done." }
    : data.state === "no_products" ? { title: "No products to invoice yet", body: isOwner ? "Add what you sell in Company settings → Payments." : "Ask your owner to add products in Company settings." } : null;

  return (
    <section className="card" aria-labelledby="c-inv" id="c-invoice" style={{ scrollMarginTop: 80 }}>
      <div className="row between" style={{ flexWrap: "wrap", gap: 8 }}>
        <h2 id="c-inv">Invoices</h2>
        {!unavailable && !data.blocked && !open && <button type="button" className="btn sm lime" onClick={start}>Send an invoice</button>}
      </div>

      {unavailable ? (
        <div className="empty">
          <h3 className="h3">{unavailable.title}</h3>
          <span className="small">{unavailable.body}</span>
          {isOwner && <Link className="btn ghost sm" href="/app/settings?tab=payments">Open Company settings</Link>}
        </div>
      ) : data.blocked ? <p className="notice" role="note" style={{ margin: 0 }}>{data.blocked}</p> : open && (
        <form className="stack" style={{ gap: 12 }} onSubmit={submit} noValidate aria-label={`Invoice for ${name}`}>
          <fieldset className="stack" style={{ gap: 8, border: 0, padding: 0, margin: 0 }} aria-describedby={fe("items") ? "inv-items-e" : undefined}>
            <legend className="eyebrow" style={{ marginBottom: 4 }}>Products</legend>
            {lines.map((l, n) => (
              <div className="row" style={{ gap: 8, flexWrap: "wrap", alignItems: "flex-end" }} key={n}>
                <div className="field grow" style={{ minWidth: 180, flex: 1 }}>
                  <label htmlFor={`inv-p${n}`} className="sr-only">Product {n + 1}</label>
                  <select id={`inv-p${n}`} className="select" value={l.productId} onChange={(e) => setLines(lines.map((x, i) => (i === n ? { ...x, productId: e.target.value } : x)))}>
                    {data.products.map((p) => <option key={p.id} value={p.id} disabled={lines.some((x, i) => i !== n && x.productId === p.id)}>{p.name} · {p.price}</option>)}
                  </select>
                </div>
                <div className="field" style={{ width: 88 }}>
                  <label htmlFor={`inv-q${n}`} className="sr-only">Quantity for product {n + 1}</label>
                  <input id={`inv-q${n}`} className="input" inputMode="numeric" value={l.quantity}
                    onChange={(e) => setLines(lines.map((x, i) => (i === n ? { ...x, quantity: e.target.value.replace(/\D/g, "").slice(0, 3) } : x)))} />
                </div>
                {lines.length > 1 && <button type="button" className="btn ghost sm" onClick={() => setLines(lines.filter((_, i) => i !== n))} aria-label={`Remove product ${n + 1}`}>Remove</button>}
              </div>
            ))}
            {lines.length < Math.min(10, data.products.length) && (
              <button type="button" className="btn ghost sm" style={{ alignSelf: "flex-start" }}
                onClick={() => setLines([...lines, { productId: data.products.find((p) => !lines.some((x) => x.productId === p.id))?.id ?? "", quantity: "1" }])}>Add another product</button>
            )}
            {fe("items") && <p className="ferr" id="inv-items-e" role="alert">{fe("items")}</p>}
          </fieldset>
          <div className="split even">
            <div className="field">
              <label htmlFor="inv-email">Send to</label>
              <input id="inv-email" type="email" className={"input" + (fe("customerEmail") ? " err" : "")} autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} maxLength={254}
                aria-invalid={!!fe("customerEmail")} aria-describedby={fe("customerEmail") ? "inv-email-e" : "inv-email-h"} />
              {fe("customerEmail") ? <p className="ferr" id="inv-email-e" role="alert">{fe("customerEmail")}</p> : <span className="small muted" id="inv-email-h">Change it if they asked for the invoice to go elsewhere.</span>}
            </div>
            <div className="field">
              <label htmlFor="inv-due">Due</label>
              <select id="inv-due" className="select" value={due} onChange={(e) => setDue(Number(e.target.value))}>{DUE.map(([d, l]) => <option key={d} value={d}>{l}</option>)}</select>
            </div>
          </div>
          <div className="field">
            <label htmlFor="inv-note">Note on the invoice (optional)</label>
            <input id="inv-note" className="input" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} placeholder="Thanks for your time today" />
          </div>
          {err && !err.field && <p className="ferr" role="alert">{err.msg}</p>}
          <div className="row" style={{ gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <button type="submit" className="btn lime" disabled={pending} aria-busy={pending}>{pending ? "Sending…" : `Send invoice${total ? ` · ${fmt(total)}` : ""}`}</button>
            <button type="button" className="btn ghost" onClick={() => { setOpen(false); setErr(null); }}>Cancel</button>
          </div>
          <p className="small muted" style={{ margin: 0 }}>{name} gets an email from your business with a secure page to pay by card or bank. You can copy the pay link to share on the call.</p>
        </form>
      )}

      {data.invoices.length > 0 ? (
        <ul className="list" aria-label="Invoices for this lead">
          {data.invoices.map((i) => (
            <li key={i.id} className="li" style={{ flexWrap: "wrap", gap: 8 }}>
              <span className="small grow"><b>{i.amount}</b> <span className="muted">· {i.lines} · {i.number ? `${i.number} · ` : ""}{i.sent}</span>
                {i.problem && <><br /><span className="ferr" role="note">{i.problem}</span></>}</span>
              <span className={i.status === "paid" ? "tag ok" : i.status === "open" ? "tag lime" : "tag"}>{i.statusLabel}</span>
              {i.payUrl && <button type="button" className="btn ghost sm" onClick={() => copy(i.payUrl!)}>Copy pay link</button>}
              {(i.payUrl || i.pdfUrl) && <a className="btn ghost sm" href={i.payUrl ?? i.pdfUrl!} target="_blank" rel="noopener noreferrer">View<span className="sr-only"> invoice {i.number ?? ""} (opens in a new tab)</span></a>}
              {i.canVoid && <button type="button" className="btn ghost sm" disabled={pending} onClick={() => voidIt(i)}>Void</button>}
            </li>
          ))}
        </ul>
      ) : !unavailable && !open && <p className="small muted" style={{ margin: 0 }}>No invoices yet. Send one when {name} is ready to buy, even while you’re on the call.</p>}
      {dialog}
    </section>
  );
}
