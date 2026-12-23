/**
 * Console SMS routes and prices (client). A route is an ordered list of partners: the gateway tries the first and
 * fails over down the list. Each partner has its own markup on its buying price (owner, 13 Dec 2026), and the price
 * check shows, partner by partner, what we would keep if a message failed over to it, so a markup can be set before a
 * failover ever runs at a loss. Every value is checked again on the server.
 */
"use client";
import Link from "next/link";
import { useState, type ReactNode } from "react";
import { useRun } from "@/components/console/useRun";
import { FIELDS_GRID, FormDialog, runForm, type FormError } from "@/components/console/FormDialog";
import type { RouteSlotPrice, RouteView } from "@/products/messaging/messaging";
import { publishFxRate, routePrices, saveRoute, setCreditValue } from "../actions";
import { ago, buying, CLASS_LABEL, credits, minorDigits, network } from "../format";

type Partner = { id: string; name: string; status: string; currency: string };
type Slot = { partnerId: string; pct: string; fixed: string };
type Form = { routeId?: string; tenantId: string; country: string; network: string; class: string; slots: Slot[]; priced: boolean; senderMode: "any" | "listed"; senders: string };

const UCR = 1_000_000;
const blank = (p: Partner[]): Form => ({ tenantId: "", country: "NG", network: "*", class: "*", priced: true, senderMode: "any", senders: "",
  slots: p.slice(0, 2).map((x) => ({ partnerId: x.id, pct: "20", fixed: "0" })) });
const toForm = (r: RouteView): Form => ({ routeId: r.id, tenantId: r.tenantId ?? "", country: r.country, network: r.network, class: r.class,
  priced: r.partners.some((p) => p.markupPct !== null), senderMode: r.senderMode, senders: r.senders.join("\n"),
  slots: r.partners.map((p) => ({ partnerId: p.id, pct: String(p.markupPct ?? 20), fixed: String((p.markupUcr ?? 0) / UCR) })) });

/** Renders routes, credit value and exchange rates. */
export function RoutesView({ routes, partners, businesses, credit, fx, tabs }: {
  routes: RouteView[]; partners: Partner[]; businesses: { id: string; name: string }[];
  credit: { currency: string; minorPerCredit: number } | null; fx: { day: string; base: string; quote: string; rate: string; publishedAt: Date }[]; tabs: ReactNode;
}) {
  const { run } = useRun();
  const [edit, setEdit] = useState<Form | null>(null);
  const [check, setCheck] = useState<RouteView | null>(null);
  const [cv, setCv] = useState(false);
  const [rate, setRate] = useState(false);
  const bizName = new Map(businesses.map((b) => [b.id, b.name]));
  const add = () => setEdit(blank(partners));
  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS gateway</span><h1 className="display d-m">Routes & prices</h1>
        <p className="lede">Which partners carry each country, network and type of message, in failover order, and the markup on each one.</p></div>
        <div className="ph-r">{partners.length > 0 && <button type="button" className="btn lime" onClick={add}>Add route</button>}</div></div>
      {tabs}
      <div className="kpis k4">
        <div className="kpi"><span className="eyebrow">One credit is worth</span><b>{credit ? `${credit.currency} ${(credit.minorPerCredit / 10 ** minorDigits(credit.currency)).toLocaleString("en-GB", { maximumFractionDigits: 6 })}` : "Not set"}</b>
          <span className="delta"><button type="button" className="btn ghost sm" onClick={() => setCv(true)}>{credit ? "Change value" : "Set value"}</button></span></div>
        <div className="kpi"><span className="eyebrow">Routes</span><b>{routes.length}</b><span className="delta">{routes.filter((r) => r.tenantId).length} for one business</span></div>
        <div className="kpi"><span className="eyebrow">Priced by markup</span><b>{routes.filter((r) => r.partners.some((p) => p.markupPct !== null)).length}</b><span className="delta">the rest use rate cards</span></div>
        <div className="kpi"><span className="eyebrow">Sender lists</span><b>{routes.filter((r) => r.senderMode === "listed").length}</b><span className="delta">routes that carry listed names only</span></div>
      </div>
      {!partners.length ? (
        <section className="panel empty"><h2 className="h2">Add a partner first</h2><span className="small">A route lists the partners that carry it, so it needs at least one.</span><Link className="btn ghost" href="/console/sms/partners?add=1">Add partner</Link></section>
      ) : routes.length ? (
        <><div className="tbl-wrap wide-only" role="region" aria-label="Routes" tabIndex={0}><table className="tbl"><thead><tr>
          <th>Country</th><th>Network</th><th>Type</th><th>For</th><th>Partners in order, with markup</th><th>Sender names</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>
          {routes.map((r) => (
            <tr key={r.id}>
              <td className="num">{r.country}</td><td className="small">{network(r.network)}</td><td className="small">{CLASS_LABEL[r.class]}</td>
              <td className="small">{r.tenantId ? bizName.get(r.tenantId) ?? "One business" : "Everyone"}</td>
              <td><ol className="small" style={{ margin: 0, paddingLeft: 18 }}>{r.partners.map((p) => (
                <li key={p.id}>{p.name}{p.status !== "active" && <span className="muted"> ({p.status === "paused" ? "paused" : "moved back"})</span>}
                  {p.markupPct !== null && <span className="num muted"> +{p.markupPct}%{p.markupUcr ? ` +${credits(p.markupUcr)} cr` : ""}</span>}</li>))}</ol></td>
              <td className="small">{r.senderMode === "any" ? "Any approved name" : `${r.senders.length} listed`}</td>
              <td className="acts">
                <button type="button" className="btn ghost sm" onClick={() => setEdit(toForm(r))} aria-label={`Change the ${r.country} ${r.network} route`}>Change</button>
                <button type="button" className="btn ghost sm" onClick={() => setCheck(r)} aria-label={`Check prices on the ${r.country} ${r.network} route`}>Check prices</button>
              </td>
            </tr>))}
        </tbody></table></div>
        <section className="panel narrow-only" aria-label="Routes"><div className="list">{routes.map((r) => (
          <div className="li" key={r.id} style={{ flexWrap: "wrap" }}><span className="grow"><b className="small">{r.country} · {network(r.network)} · {CLASS_LABEL[r.class]}</b>
            <small>{r.tenantId ? bizName.get(r.tenantId) ?? "One business" : "Everyone"} · {r.partners.map((p) => p.name).join(" → ")} · {r.senderMode === "any" ? "any approved name" : `${r.senders.length} ${r.senders.length === 1 ? "name" : "names"} listed`}</small></span>
            <span className="row" style={{ gap: 8 }}>
              <button type="button" className="btn ghost sm" onClick={() => setEdit(toForm(r))} aria-label={`Change the ${r.country} ${r.network} route`}>Change</button>
              <button type="button" className="btn ghost sm" onClick={() => setCheck(r)} aria-label={`Check prices on the ${r.country} ${r.network} route`}>Check prices</button></span></div>))}</div></section></>
      ) : <section className="panel empty"><h2 className="h2">No routes yet</h2><span className="small">Without a route, messages to a country are refused before they are charged.</span><button type="button" className="btn ghost" onClick={add}>Add route</button></section>}
      <section className="panel" aria-labelledby="fx-h"><div className="panel-h"><h2 className="h2" id="fx-h">Exchange rates</h2><span className="small muted">Turn each partner’s buying price into credits. The newest rate for each pair counts.</span>
        <button type="button" className="btn ghost sm" onClick={() => setRate(true)}>Publish a rate</button></div>
        {fx.length ? <div className="list">{fx.map((x) => (
          <div className="li" key={x.base + x.quote}><span className="grow"><b className="small num">1 {x.base} = {x.rate} {x.quote}</b><small>for {x.day} · published {ago(x.publishedAt)}</small></span></div>))}</div>
          : <div className="empty"><b className="h2">No rates yet</b><span className="small">A partner that bills in another currency than the credit value can’t be priced until its rate is published.</span></div>}
      </section>
      {edit && <RouteDialog form={edit} partners={partners} businesses={businesses} onClose={() => setEdit(null)}
        submit={(f) => runForm(run, saveRoute(toInput(f)), () => setEdit(null))} />}
      {check && <PriceCheck route={check} onClose={() => setCheck(null)} />}
      {cv && <CreditDialog credit={credit} onClose={() => setCv(false)} submit={(i) => runForm(run, setCreditValue(i), () => setCv(false))} />}
      {rate && <RateDialog onClose={() => setRate(false)} submit={(i, onFail) => run(publishFxRate(i), { onOk: () => setRate(false), onFail }).then((e) => (e ? { error: e, field: "rate" } : undefined))} />}
    </>
  );
}

/** The form as the server's route input. Markups are typed in credits and percent; the server stores µcr. */
function toInput(f: Form) {
  const senders = f.senders.split(/[\n,]/).map((s) => s.trim()).filter(Boolean);
  return { ...(f.tenantId ? { tenantId: f.tenantId } : {}), country: f.country.trim().toUpperCase(), network: f.network.trim().toLowerCase() || "*", class: f.class,
    partnerIds: f.slots.map((s) => s.partnerId),
    ...(f.priced ? { markups: f.slots.map((s) => ({ pct: Number(s.pct), ucr: Math.round(Number(s.fixed) * UCR) })) } : {}),
    senderMode: f.senderMode, ...(f.senderMode === "listed" ? { senders } : {}) };
}

function RouteDialog({ form, partners, businesses, onClose, submit }: { form: Form; partners: Partner[]; businesses: { id: string; name: string }[];
  onClose: () => void; submit: (f: Form) => Promise<FormError> }) {
  const [f, setF] = useState(form);
  const slot = (i: number, patch: Partial<Slot>) => setF({ ...f, slots: f.slots.map((s, j) => (j === i ? { ...s, ...patch } : s)) });
  const move = (i: number, d: -1 | 1) => { const s = [...f.slots]; [s[i], s[i + d]] = [s[i + d], s[i]]; setF({ ...f, slots: s }); };
  const unused = partners.filter((p) => !f.slots.some((s) => s.partnerId === p.id));
  const go = async () => {
    if (!f.slots.length) return "Pick at least one partner.";
    if (f.priced && f.slots.some((s) => !(Number(s.pct) >= 0) || !(Number(s.fixed) >= 0))) return "A markup can’t be negative or empty. Use 0 for none.";
    return submit(f);
  };
  return (
    <FormDialog eyebrow="SMS route" title={form.routeId ? "Change route" : "Add a route"} verb="Save route" wide onClose={onClose} onSubmit={go}>
      <div style={FIELDS_GRID}>
        <div className="field"><label htmlFor="rt-b">For</label><select id="rt-b" className="select" value={f.tenantId} disabled={!!form.routeId} onChange={(e) => setF({ ...f, tenantId: e.target.value })}>
          <option value="">Everyone (platform route)</option>{businesses.map((b) => <option key={b.id} value={b.id}>{b.name} only</option>)}</select></div>
        <div className="field"><label htmlFor="rt-c">Country</label><input id="rt-c" name="country" className="input" maxLength={2} disabled={!!form.routeId} value={f.country} onChange={(e) => setF({ ...f, country: e.target.value })} /><small className="muted">Two letters, like NG.</small></div>
        <div className="field"><label htmlFor="rt-n">Network</label><input id="rt-n" name="network" className="input" spellCheck={false} disabled={!!form.routeId} value={f.network} onChange={(e) => setF({ ...f, network: e.target.value })} /><small className="muted">A network key like mtn, or * for every network.</small></div>
        <div className="field"><label htmlFor="rt-k">Type of message</label><select id="rt-k" className="select" disabled={!!form.routeId} value={f.class} onChange={(e) => setF({ ...f, class: e.target.value })}>
          {Object.entries(CLASS_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></div>
      </div>
      <fieldset className="stack s8" style={{ border: 0, padding: 0, margin: 0 }}><legend className="flabel">Partners, in the order they are tried</legend>
        <label className="check small"><input type="checkbox" checked={f.priced} onChange={(e) => setF({ ...f, priced: e.target.checked })} /> Price this route from each partner’s buying price plus a markup</label>
        {f.slots.map((s, i) => (
          <div key={i} className="row" style={{ gap: 8, flexWrap: "wrap", alignItems: "flex-end" }}>
            <span className="num" aria-hidden="true">{i + 1}.</span>
            <div className="field" style={{ flex: "2 1 180px" }}><label htmlFor={`rt-p${i}`}>{i === 0 ? "First choice" : `Backup ${i}`}</label>
              <select id={`rt-p${i}`} name={i === 0 ? "partnerIds" : undefined} className="select" value={s.partnerId} onChange={(e) => slot(i, { partnerId: e.target.value })}>
                {partners.filter((p) => p.id === s.partnerId || !f.slots.some((x) => x.partnerId === p.id)).map((p) => <option key={p.id} value={p.id}>{p.name} ({p.currency})</option>)}</select></div>
            {f.priced && <>
              <div className="field" style={{ flex: "1 1 90px" }}><label htmlFor={`rt-m${i}`}>Markup %</label><input id={`rt-m${i}`} name={i === 0 ? "markups" : `markups.${i}.pct`} className="input num" inputMode="decimal" value={s.pct} onChange={(e) => slot(i, { pct: e.target.value })} /></div>
              <div className="field" style={{ flex: "1 1 110px" }}><label htmlFor={`rt-f${i}`}>Plus credits</label><input id={`rt-f${i}`} className="input num" inputMode="decimal" value={s.fixed} onChange={(e) => slot(i, { fixed: e.target.value })} /></div></>}
            <button type="button" className="btn ghost sm" disabled={i === 0} onClick={() => move(i, -1)} aria-label={`Move partner ${i + 1} up`}>Move up</button>
            <button type="button" className="btn ghost sm" disabled={f.slots.length === 1} onClick={() => setF({ ...f, slots: f.slots.filter((_, j) => j !== i) })} aria-label={`Remove partner ${i + 1}`}>Remove</button>
          </div>))}
        {unused.length > 0 && f.slots.length < 10 && <button type="button" className="btn ghost sm" style={{ alignSelf: "flex-start" }}
          onClick={() => setF({ ...f, slots: [...f.slots, { partnerId: unused[0].id, pct: f.slots.at(-1)?.pct ?? "20", fixed: "0" }] })}>Add a backup partner</button>}
        {f.priced && <small className="muted">A message is charged the highest sell price of the partners that can carry it, so a failover never runs at a loss.</small>}
      </fieldset>
      <fieldset className="stack s8" style={{ border: 0, padding: 0, margin: 0 }}><legend className="flabel">Sender names this route carries</legend>
        <label className="check small"><input type="radio" name="rt-sm" checked={f.senderMode === "any"} onChange={() => setF({ ...f, senderMode: "any" })} /> Any approved sender name</label>
        <label className="check small"><input type="radio" name="rt-sm" checked={f.senderMode === "listed"} onChange={() => setF({ ...f, senderMode: "listed" })} /> Only the names listed here</label>
        {f.senderMode === "listed" && <div className="field"><label htmlFor="rt-s">Sender names, one a line</label>
          <textarea id="rt-s" name="senders" className="input" rows={4} spellCheck={false} value={f.senders} onChange={(e) => setF({ ...f, senders: e.target.value })} />
          <small className="muted">Matched without case. A message from any other name is refused before it is charged.</small></div>}
      </fieldset>
    </FormDialog>
  );
}

function PriceCheck({ route, onClose }: { route: RouteView; onClose: () => void }) {
  const [q, setQ] = useState({ network: route.network === "*" ? "" : route.network, class: route.class === "*" ? "marketing" : route.class });
  const [res, setRes] = useState<{ chargedUcr: number | null; slots: RouteSlotPrice[]; routeId: string | null } | null>(null);
  const go = async () => {
    if (!q.network.trim()) return "Enter the network to check, like mtn.";
    const r = await routePrices({ ...(route.tenantId ? { tenantId: route.tenantId } : {}), country: route.country, network: q.network.trim().toLowerCase(), class: q.class });
    if (!r.ok) return r.error;
    setRes(r.data);
  };
  return (
    <FormDialog eyebrow={`${route.country} route`} title="Check prices" verb="Check prices" wide cancelLabel={res ? "Close" : "Cancel"} onClose={onClose} onSubmit={go}>
      <div style={FIELDS_GRID}>
        <div className="field"><label htmlFor="pc-n">Network</label><input id="pc-n" className="input" spellCheck={false} value={q.network} onChange={(e) => setQ({ ...q, network: e.target.value })} /></div>
        <div className="field"><label htmlFor="pc-k">Type of message</label><select id="pc-k" className="select" value={q.class} onChange={(e) => setQ({ ...q, class: e.target.value })}>
          {Object.entries(CLASS_LABEL).filter(([k]) => k !== "*").map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></div>
      </div>
      <div aria-live="polite">{res && (res.routeId ? <>
        <p className="small">A part is charged <b className="num">{credits(res.chargedUcr)}</b> credits{res.chargedUcr === null ? " (no price: messages here are refused)" : ""}.</p>
        <div className="tbl-wrap"><table className="tbl"><thead><tr><th>#</th><th>Partner</th><th className="r">Buys at</th><th className="r">In credits</th><th className="r">Sells at</th><th className="r">We keep</th></tr></thead><tbody>
          {res.slots.map((s) => <tr key={s.partnerId}><td className="num">{s.position}</td><td className="small">{s.partner}</td><td className="r num">{buying(s.costMilliMinor, s.currency)}</td>
            <td className="r num">{credits(s.costUcr)}</td><td className="r num">{credits(s.sellUcr)}</td>
            <td className="r num">{s.keepUcr === null ? "—" : s.keepUcr < 0 ? <span className="st bad">Loss {credits(-s.keepUcr)}</span> : credits(s.keepUcr)}</td></tr>)}
        </tbody></table></div>
        {res.slots.some((s) => s.costUcr === null) && <p className="notice small">A partner without a buying price or exchange rate can’t be priced, so the route has no markup price until it has one.</p>}
      </> : <p className="small">No route carries that network and type for this business, so those messages are refused before they are charged.</p>)}</div>
    </FormDialog>
  );
}

function CreditDialog({ credit, onClose, submit }: { credit: { currency: string; minorPerCredit: number } | null; onClose: () => void;
  submit: (i: { currency: string; minorPerCredit: number }) => Promise<FormError> }) {
  const [c, setC] = useState({ currency: credit?.currency ?? "USD", value: credit ? String(credit.minorPerCredit / 10 ** minorDigits(credit.currency)) : "" });
  // Stored in minor units (cents, kobo), up to six decimals; typed in the main unit.
  const minor = () => Math.round(Number(c.value) * 10 ** minorDigits(c.currency.trim().toUpperCase()) * 1e6) / 1e6;
  return (
    <FormDialog eyebrow="Prices" title="Set what one credit is worth" verb="Save value" onClose={onClose}
      onSubmit={async () => (Number(c.value) > 0 ? submit({ currency: c.currency.trim().toUpperCase(), minorPerCredit: minor() }) : "Enter a value above zero.")}>
      <p className="small">Buying prices are turned into credits with this value. It applies to the next message accepted; messages already accepted keep their price.</p>
      <div style={FIELDS_GRID}>
        <div className="field"><label htmlFor="cv-c">Currency</label><input id="cv-c" name="currency" className="input" maxLength={3} value={c.currency} onChange={(e) => setC({ ...c, currency: e.target.value })} /></div>
        <div className="field"><label htmlFor="cv-v">One credit is worth</label><input id="cv-v" name="minorPerCredit" className="input num" inputMode="decimal" value={c.value} onChange={(e) => setC({ ...c, value: e.target.value })} /><small className="muted">In the main unit, like 0.085 for 8.5 cents.</small></div>
      </div>
    </FormDialog>
  );
}

function RateDialog({ onClose, submit }: { onClose: () => void;
  submit: (i: { day: string; base: string; quote: string; rate: number; confirmMove?: boolean }, onFail: (r: { error: string; field?: string }) => void) => Promise<FormError> }) {
  const [r, setR] = useState({ day: new Date().toISOString().slice(0, 10), base: "NGN", quote: "USD", rate: "", confirm: false });
  const [big, setBig] = useState(false);
  const go = () => Number(r.rate) > 0
    ? submit({ day: r.day, base: r.base.trim().toUpperCase(), quote: r.quote.trim().toUpperCase(), rate: Number(r.rate), ...(r.confirm ? { confirmMove: true } : {}) },
      (e) => { if (e.field === "confirmMove") setBig(true); })
    : Promise.resolve("Enter a rate above zero.");
  return (
    <FormDialog eyebrow="Prices" title="Publish an exchange rate" verb="Publish rate" onClose={onClose} onSubmit={go}>
      <div style={FIELDS_GRID}>
        <div className="field"><label htmlFor="fx-d">For the day</label><input id="fx-d" name="day" type="date" className="input" value={r.day} onChange={(e) => setR({ ...r, day: e.target.value })} /></div>
        <div className="field"><label htmlFor="fx-b">One of</label><input id="fx-b" className="input" maxLength={3} value={r.base} onChange={(e) => setR({ ...r, base: e.target.value })} /></div>
        <div className="field"><label htmlFor="fx-q">Is worth, in</label><input id="fx-q" name="quote" className="input" maxLength={3} value={r.quote} onChange={(e) => setR({ ...r, quote: e.target.value })} /></div>
        <div className="field"><label htmlFor="fx-r">Rate</label><input id="fx-r" name="rate" className="input num" inputMode="decimal" value={r.rate} onChange={(e) => setR({ ...r, rate: e.target.value })} /></div>
      </div>
      {big && <label className="check small"><input type="checkbox" checked={r.confirm} onChange={(e) => setR({ ...r, confirm: e.target.checked })} /> I’ve checked it: publish this rate even though it is more than 20% from the one in use</label>}
    </FormDialog>
  );
}
