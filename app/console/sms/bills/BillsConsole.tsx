/**
 * Console airtime and bills (client): products with our fee, the daily limit and code threshold, unclear orders to
 * decide, and 30 days of purchases per business. The server checks every change, asks for the person's code where
 * money is at stake, and writes the audit entry; this file only gathers the input.
 */
"use client";
import { useState, type ReactNode } from "react";
import { useRun } from "@/components/console/useRun";
import { FormDialog, runForm } from "@/components/console/FormDialog";
import type { BillProduct, BillReview } from "@/products/messaging/messaging";
import { resolveBillOrder, saveBillProduct, setBillBusiness, setBillSettings } from "../actions";
import { BILL_KIND_WORDS, naira } from "../../../sms/bills/words";

type Product = BillProduct & { code: string | null; active: boolean };
type Review = BillReview & { business: string };
type Traffic = { tenantId: string; name: string; orders: number; deliveredMinor: number; credits: number; failed: number };
type Kind = BillProduct["kind"];
type Enabled = { tenantId: string; name: string; note: string | null; enabledAt: Date };
type Settings = { dailyLimitMinor: number; codeAboveMinor: number; settleDays: number };
const n = (x: number) => x.toLocaleString("en-GB");

/** Renders the tab. */
export function BillsConsole({ products, settings, review, traffic, enabled, tenants, tabs }: { products: Product[]; settings: Settings;
  review: Review[]; traffic: Traffic[]; enabled: Enabled[]; tenants: { id: string; name: string }[]; tabs: ReactNode }) {
  const { run } = useRun();
  const [editing, setEditing] = useState<Product | "new" | null>(null);
  const [limits, setLimits] = useState(false);
  const [deciding, setDeciding] = useState<{ o: Review; outcome: "done" | "failed" } | null>(null);
  const [switching, setSwitching] = useState<Enabled | "on" | null>(null);
  const delivered = traffic.reduce((a, r) => a + r.deliveredMinor, 0);
  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS gateway</span><h1 className="display d-m">Airtime and bills</h1>
        <p className="lede">What businesses can buy with their credits, our fee on each, and the limits that guard their money.</p></div>
        <div className="ph-r"><button type="button" className="btn lime" onClick={() => setEditing("new")}>Add a product</button></div></div>
      {tabs}
      <div className="kpis k4">
        <div className="kpi"><span className="eyebrow">Daily limit</span><b>{naira(settings.dailyLimitMinor)}</b><span className="delta">per business, Lagos day; paid credits wait {settings.settleDays} day{settings.settleDays === 1 ? "" : "s"}</span></div>
        <div className="kpi"><span className="eyebrow">Code above</span><b>{naira(settings.codeAboveMinor)}</b><span className="delta"><button type="button" className="btn ghost sm" onClick={() => setLimits(true)}>Change limits</button></span></div>
        <div className="kpi"><span className="eyebrow">To decide</span><b>{n(review.filter((r) => r.status === "review").length)}</b><span className="delta">{n(review.filter((r) => r.status === "checking").length)} still being checked</span></div>
        <div className="kpi"><span className="eyebrow">Delivered (30 days)</span><b>{naira(delivered)}</b><span className="delta">from {n(traffic.length)} business{traffic.length === 1 ? "" : "es"}</span></div>
      </div>

      <section className="panel" aria-labelledby="br-h"><div className="panel-h"><h2 className="h2" id="br-h">Orders with an unclear outcome</h2></div>
        {review.length ? <div className="list">{review.map((o) => (
          <div className="li" key={o.id}><span className="grow"><b className="small">{o.business} · {BILL_KIND_WORDS[o.kind]} {o.biller} · {naira(o.amountMinor)} · ends {o.accountEnd}</b>
            <small>Our id <span className="num">{o.id}</span> · {o.via ?? "provider unknown"}{o.providerRef ? ` ref ${o.providerRef}` : ""} · tried {o.attempts}× · {new Date(o.createdAt).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}</small></span>
            <span className={"st " + (o.status === "review" ? "warn" : "")}>{o.status === "review" ? "Decide" : "Checking"}</span>
            <button type="button" className="btn ghost sm" onClick={() => setDeciding({ o, outcome: "done" })} aria-label={`Mark order ${o.id} delivered`}>Delivered</button>
            <button type="button" className="btn ghost sm" onClick={() => setDeciding({ o, outcome: "failed" })} aria-label={`Mark order ${o.id} not delivered and refund`}>Refund</button>
          </div>))}</div>
          : <p className="small muted pad">Nothing unclear. Orders the provider can’t account for land here after a day.</p>}
      </section>

      <section className="panel" aria-labelledby="bb-h"><div className="panel-h"><h2 className="h2" id="bb-h">Businesses that may buy</h2>
        <button type="button" className="btn ghost sm" onClick={() => setSwitching("on")}>Switch on for a business</button></div>
        {enabled.length ? <div className="list">{enabled.map((e) => (
          <div className="li" key={e.tenantId}><span className="grow"><b className="small">{e.name}</b>
            <small>Since {new Date(e.enabledAt).toLocaleDateString("en-GB", { dateStyle: "medium" })}{e.note ? ` · ${e.note}` : ""}</small></span>
            <button type="button" className="btn ghost sm" onClick={() => setSwitching(e)} aria-label={`Switch off for ${e.name}`}>Switch off</button></div>))}</div>
          : <p className="small muted pad">None yet. Airtime can’t be taken back, so switch it on only for businesses whose identity you’ve checked.</p>}
      </section>

      <section className="panel" aria-labelledby="bp-h"><div className="panel-h"><h2 className="h2" id="bp-h">Products</h2></div>
        {products.length ? <div className="tbl-wrap" role="region" aria-labelledby="bp-h" tabIndex={0}><table className="tbl"><thead><tr>
          <th>Product</th><th>Kind</th><th>Biller</th><th className="r">Price</th><th className="r">Fee</th><th>On sale</th><th><span className="sr-only">Change</span></th></tr></thead><tbody>
          {products.map((p) => <tr key={p.id}><td>{p.name}{p.code ? <small className="muted num"> {p.code}</small> : null}</td><td>{BILL_KIND_WORDS[p.kind]}</td><td className="num">{p.biller}</td>
            <td className="r num">{p.fixedMinor !== null ? naira(p.fixedMinor) : `${naira(p.minMinor!)}–${naira(p.maxMinor!)}`}</td><td className="r num">{p.feePct}%</td>
            <td>{p.active ? "Yes" : "No"}</td><td><button type="button" className="btn ghost sm" onClick={() => setEditing(p)} aria-label={`Change ${p.name}`}>Change</button></td></tr>)}
        </tbody></table></div> : <p className="small muted pad">No products yet, so businesses can’t buy anything. Add airtime for each network first.</p>}
      </section>

      <section className="panel" aria-labelledby="bt-h"><div className="panel-h"><h2 className="h2" id="bt-h">Purchases, last 30 days</h2></div>
        {traffic.length ? <div className="tbl-wrap" role="region" aria-labelledby="bt-h" tabIndex={0}><table className="tbl"><thead><tr>
          <th>Business</th><th className="r">Orders</th><th className="r">Delivered</th><th className="r">Credits</th><th className="r">Not delivered</th></tr></thead><tbody>
          {traffic.map((r) => <tr key={r.tenantId}><td>{r.name}</td><td className="r num">{n(r.orders)}</td><td className="r num">{naira(r.deliveredMinor)}</td><td className="r num">{n(r.credits)}</td><td className="r num">{n(r.failed)}</td></tr>)}
        </tbody></table></div> : <p className="small muted pad">No business has bought airtime or paid a bill in the last 30 days.</p>}
      </section>

      {editing && <ProductDialog product={editing === "new" ? null : editing} onClose={() => setEditing(null)} submit={(v) => runForm(run, saveBillProduct(v), () => setEditing(null))} />}
      {limits && <LimitsDialog settings={settings} onClose={() => setLimits(false)} submit={(v) => runForm(run, setBillSettings(v), () => setLimits(false))} />}
      {switching && <SwitchDialog target={switching} tenants={tenants.filter((x) => !enabled.some((e) => e.tenantId === x.id))} onClose={() => setSwitching(null)}
        submit={(v) => runForm(run, setBillBusiness(v), () => setSwitching(null))} />}
      {deciding && <DecideDialog {...deciding} onClose={() => setDeciding(null)} submit={(v) => runForm(run, resolveBillOrder({ id: deciding.o.id, outcome: deciding.outcome, ...v }), () => setDeciding(null))} />}
    </>
  );
}

const naira0 = (minor: number | null) => (minor === null ? "" : String(minor / 100));

function ProductDialog({ product, onClose, submit }: { product: Product | null; onClose: () => void; submit: (v: Record<string, unknown>) => ReturnType<typeof runForm> }) {
  const [kind, setKind] = useState<Kind>(product?.kind ?? "airtime");
  const [biller, setBiller] = useState(product?.biller ?? "");
  const [name, setName] = useState(product?.name ?? "");
  const [code, setCode] = useState(product?.code ?? "");
  const [fixed, setFixed] = useState(naira0(product?.fixedMinor ?? null));
  const [min, setMin] = useState(naira0(product?.minMinor ?? null));
  const [max, setMax] = useState(naira0(product?.maxMinor ?? null));
  const [fee, setFee] = useState(String(product?.feePct ?? 0));
  const [active, setActive] = useState(product?.active ?? true);
  const plan = kind === "data" || kind === "tv";
  return (
    <FormDialog eyebrow="Airtime and bills" title={product ? `Change ${product.name}` : "Add a product"} verb="Save product" onClose={onClose}
      onSubmit={() => submit({ ...(product ? { id: product.id } : {}), kind, biller: biller.trim(), name: name.trim(), feePct: Number(fee), active,
        ...(plan ? { code: code.trim(), fixedNaira: Number(fixed) } : { minNaira: Number(min), maxNaira: Number(max) }) })}>
      <div className="field"><label htmlFor="pd-k">Kind</label>
        <select id="pd-k" name="kind" className="select" value={kind} disabled={!!product} onChange={(e) => setKind(e.target.value as Kind)} autoFocus={!product}>
          {(Object.keys(BILL_KIND_WORDS) as Kind[]).map((k) => <option key={k} value={k}>{BILL_KIND_WORDS[k]}</option>)}</select></div>
      <div className="field"><label htmlFor="pd-b">Biller key</label>
        <input id="pd-b" name="biller" className="input num" maxLength={30} value={biller} disabled={!!product} onChange={(e) => setBiller(e.target.value)} />
        <small className="muted">The provider’s short key: mtn, airtel, glo, 9mobile, or the biller’s (like ikedc_prepaid). It can’t change later.</small></div>
      <div className="field"><label htmlFor="pd-n">Name businesses see</label>
        <input id="pd-n" name="name" className="input" maxLength={80} value={name} onChange={(e) => setName(e.target.value)} autoFocus={!!product} /></div>
      {plan ? <>
        <div className="field"><label htmlFor="pd-c">Provider’s plan code</label>
          <input id="pd-c" name="code" className="input num" maxLength={60} value={code} disabled={!!product} onChange={(e) => setCode(e.target.value)} /></div>
        <div className="field"><label htmlFor="pd-f">Price in naira</label>
          <input id="pd-f" name="fixedNaira" className="input num" inputMode="decimal" value={fixed} onChange={(e) => setFixed(e.target.value)} /></div>
      </> : <>
        <div className="field"><label htmlFor="pd-min">Smallest amount in naira</label>
          <input id="pd-min" name="minNaira" className="input num" inputMode="decimal" value={min} onChange={(e) => setMin(e.target.value)} /></div>
        <div className="field"><label htmlFor="pd-max">Largest amount in naira</label>
          <input id="pd-max" name="maxNaira" className="input num" inputMode="decimal" value={max} onChange={(e) => setMax(e.target.value)} /></div>
      </>}
      <div className="field"><label htmlFor="pd-fee">Our fee, percent</label>
        <input id="pd-fee" name="feePct" className="input num" inputMode="decimal" value={fee} onChange={(e) => setFee(e.target.value)} />
        <small className="muted">Added to the amount before it is turned into credits. Purchases already paid keep theirs.</small></div>
      <label className="check small"><input type="checkbox" name="active" checked={active} onChange={(e) => setActive(e.target.checked)} /> On sale</label>
    </FormDialog>
  );
}

function SwitchDialog({ target, tenants, onClose, submit }: { target: Enabled | "on"; tenants: { id: string; name: string }[]; onClose: () => void;
  submit: (v: { tenantId: string; on: boolean; note?: string }) => ReturnType<typeof runForm> }) {
  const on = target === "on";
  const [tenantId, setTenantId] = useState(on ? tenants[0]?.id ?? "" : target.tenantId);
  const [note, setNote] = useState("");
  return (
    <FormDialog eyebrow="Airtime and bills" title={on ? "Switch on for a business" : `Switch off for ${target.name}?`} verb={on ? "Switch on" : "Switch off"} danger={!on} onClose={onClose}
      onSubmit={() => submit({ tenantId, on, ...(note.trim() ? { note: note.trim() } : {}) })}>
      {on ? <div className="field"><label htmlFor="sw-t">Business</label>
        <select id="sw-t" name="tenantId" className="select" value={tenantId} onChange={(e) => setTenantId(e.target.value)} autoFocus>
          {tenants.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select>
        <small className="muted">Only once you’ve checked who they are: airtime and tokens can’t be taken back.</small></div>
        : <p className="small">They can’t buy any more. Purchases already paid still go through.</p>}
      <div className="field"><label htmlFor="sw-n">Note (optional)</label>
        <input id="sw-n" name="note" className="input" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} autoFocus={!on} /></div>
    </FormDialog>
  );
}

function LimitsDialog({ settings, onClose, submit }: { settings: Settings; onClose: () => void;
  submit: (v: { dailyLimitNaira: number; codeAboveNaira: number; settleDays: number; code: string }) => ReturnType<typeof runForm> }) {
  const [daily, setDaily] = useState(String(settings.dailyLimitMinor / 100));
  const [above, setAbove] = useState(String(settings.codeAboveMinor / 100));
  const [settle, setSettle] = useState(String(settings.settleDays));
  const [code, setCode] = useState("");
  return (
    <FormDialog eyebrow="Airtime and bills" title="Change limits" verb="Save limits" onClose={onClose}
      onSubmit={() => submit({ dailyLimitNaira: Number(daily), codeAboveNaira: Number(above), settleDays: Number(settle), code: code.trim() })}>
      <div className="field"><label htmlFor="ld-d">Most a business may spend a day, in naira</label>
        <input id="ld-d" name="dailyLimitNaira" className="input num" inputMode="decimal" value={daily} onChange={(e) => setDaily(e.target.value)} autoFocus /></div>
      <div className="field"><label htmlFor="ld-a">Ask for the buyer’s code above, in naira</label>
        <input id="ld-a" name="codeAboveNaira" className="input num" inputMode="decimal" value={above} onChange={(e) => setAbove(e.target.value)} /></div>
      <div className="field"><label htmlFor="ld-s">Days a payment waits before it can buy bills</label>
        <input id="ld-s" name="settleDays" className="input num" inputMode="numeric" value={settle} onChange={(e) => setSettle(e.target.value)} />
        <small className="muted">So a card payment that is charged back can’t become airtime first. Free and promo credits never can.</small></div>
      <div className="field"><label htmlFor="ld-c">Your authenticator code</label>
        <input id="ld-c" name="code" className="input num" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} /></div>
    </FormDialog>
  );
}

function DecideDialog({ o, outcome, onClose, submit }: { o: Review; outcome: "done" | "failed"; onClose: () => void; submit: (v: { note: string; code: string }) => ReturnType<typeof runForm> }) {
  const [note, setNote] = useState("");
  const [code, setCode] = useState("");
  return (
    <FormDialog eyebrow={o.business} title={outcome === "done" ? "Mark as delivered?" : "Refund this order?"} verb={outcome === "done" ? "Mark delivered" : "Refund credits"}
      danger={outcome === "failed"} onClose={onClose} onSubmit={() => submit({ note: note.trim(), code: code.trim() })}>
      <p className="small">{outcome === "done" ? "Only once the provider’s records show it was delivered." : `Only once the provider’s records show it wasn’t delivered: ${n(o.credits)} credits go back to the business, and this can’t be undone here.`}</p>
      <div className="field"><label htmlFor="dc-n">What the provider’s records showed</label>
        <input id="dc-n" name="note" className="input" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} autoFocus /></div>
      <div className="field"><label htmlFor="dc-c">Your authenticator code</label>
        <input id="dc-c" name="code" className="input num" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} /></div>
    </FormDialog>
  );
}
