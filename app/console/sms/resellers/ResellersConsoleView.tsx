/**
 * Console Resellers (client): make a business a reseller or super reseller, set how many customers it may have and how
 * much a customer may owe it, put a business under a reseller or take it out, and the monthly fee bands. The server
 * checks every change, asks for an authenticator code when the owed ceiling goes up, and writes the audit entries;
 * this file only gathers the input.
 */
"use client";
import { useState, type ReactNode } from "react";
import { useRun } from "@/components/console/useRun";
import { FIELDS_GRID, FormDialog, runForm, type FormError } from "@/components/console/FormDialog";
import type { ResellersConsole } from "@/platform/billing/resellers";
import type { ResellerEarningsRow } from "@/products/messaging/messaging";
import { addResellerCustomer, removeResellerCustomer, saveReseller, saveResellerFees } from "../../actions";

const n = (x: number) => x.toLocaleString("en-GB");
const day = (d: Date | string) => new Date(d).toISOString().slice(0, 10);
type Row = ResellersConsole["resellers"][number];

/** Renders the page. */
export function ResellersConsoleView({ r, earnings = [], tabs }: { r: ResellersConsole; earnings?: ResellerEarningsRow[]; tabs: ReactNode }) {
  const earned = new Map(earnings.map((e) => [e.tenantId, e]));
  const { run } = useRun();
  const [editing, setEditing] = useState<Row | "new" | null>(null);
  const [adding, setAdding] = useState<Row | null>(null);
  const [removing, setRemoving] = useState<ResellersConsole["customers"][number] | null>(null);
  const [fees, setFees] = useState(false);
  const owed = r.resellers.reduce((s, x) => s + x.owed, 0);
  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS gateway</span><h1 className="display d-m">Resellers</h1>
        <p className="lede">Businesses that sell SMS credits to their own customers under their own name.</p></div>
        <div className="ph-r"><button type="button" className="btn lime" onClick={() => setEditing("new")}>Make a reseller</button></div></div>
      {tabs}
      <div className="kpis k4">
        <div className="kpi"><span className="eyebrow">Resellers</span><b>{n(r.resellers.filter((x) => x.active).length)}</b><span className="delta">{n(r.resellers.filter((x) => x.level === "super_reseller").length)} super resellers</span></div>
        <div className="kpi"><span className="eyebrow">Their customers</span><b>{n(r.customers.length)}</b><span className="delta">businesses buying from a reseller</span></div>
        <div className="kpi"><span className="eyebrow">Owed to resellers</span><b>{n(owed)}</b><span className="delta">credits given on credit</span></div>
        <div className="kpi"><span className="eyebrow">Monthly fee</span><b>{r.tiers.length ? n(r.tiers.length) : "Off"}</b><span className="delta">{r.tiers.length ? "bands by traffic" : "no bands set"}</span></div>
      </div>

      <section className="panel" aria-labelledby="rs-h"><div className="panel-h"><h2 className="h2" id="rs-h">Resellers</h2></div>
        {r.resellers.length ? <div className="list">{r.resellers.map((x) => {
          const mine = r.customers.filter((c) => c.resellerTenantId === x.tenantId);
          return <div className="li" key={x.tenantId} style={{ flexWrap: "wrap" }}><span className="grow">
            <b className="small">{x.name} {x.level === "super_reseller" ? <span className="st ok">Super reseller</span> : null} {!x.active ? <span className="st off">Off</span> : null}</b>
            <small>Code <span className="num">{x.code}</span> · {n(x.customers)} of {n(x.maxCustomers)} customers · customers may owe up to {n(x.maxOwedCredits)} credits · {x.customersTopUp ? "customers may top up themselves" : "customers buy from it only"}
              {earned.get(x.tenantId) ? ` · ${n(earned.get(x.tenantId)!.lines)} customer price lines · earned ${n(Math.floor(earned.get(x.tenantId)!.earned30d))} credits in 30 days` : ""}</small>
            {mine.length ? <small>{mine.slice(0, 8).map((c) => <span key={c.tenantId}>{c.name}{c.owed ? ` (owes ${n(c.owed)})` : ""} <button type="button" className="btn ghost sm" onClick={() => setRemoving(c)} aria-label={`Remove ${c.name} from ${x.name}`}>Remove</button> </span>)}{mine.length > 8 ? ` and ${n(mine.length - 8)} more` : ""}</small> : null}
          </span>
            <button type="button" className="btn ghost sm" onClick={() => setAdding(x)}>Add a customer</button>
            <button type="button" className="btn ghost sm" onClick={() => setEditing(x)}>Change</button>
          </div>;
        })}</div> : <section className="pad empty"><span className="small">No resellers yet. A reseller gets a sign-up link; businesses that join through it buy credits from the reseller.</span>
          <button type="button" className="btn ghost" onClick={() => setEditing("new")}>Make a reseller</button></section>}
      </section>

      <section className="panel" aria-labelledby="fe-h"><div className="panel-h"><h2 className="h2" id="fe-h">Monthly fee by traffic</h2>
        <button type="button" className="btn ghost sm" onClick={() => setFees(true)}>Change</button></div>
        <div className="pad small">{r.tiers.length
          ? <>On the 1st of each month every active reseller pays for the credits it and its customers used the month before: {r.tiers.map((t) => `up to ${n(t.upToCredits)} credits, ${n(t.feeCredits)}`).join("; ")}; above the top band, the top band’s fee.</>
          : "No fee. Add bands to charge resellers by the traffic they and their customers send."}</div>
      </section>

      {editing && <EditReseller row={editing === "new" ? null : editing} businesses={r.businesses.filter((b) => editing !== "new" || !r.resellers.some((x) => x.tenantId === b.id))} onClose={() => setEditing(null)}
        submit={(v) => runForm(run, saveReseller(v), () => setEditing(null))} />}
      {adding && <AddCustomer reseller={adding} businesses={r.businesses.filter((b) => b.id !== adding.tenantId && !r.customers.some((c) => c.tenantId === b.id))} onClose={() => setAdding(null)}
        submit={(customerTenantId, reason) => runForm(run, addResellerCustomer({ resellerTenantId: adding.tenantId, customerTenantId, reason }), () => setAdding(null))} />}
      {removing && <Remove c={removing} onClose={() => setRemoving(null)} submit={(reason) => runForm(run, removeResellerCustomer({ customerTenantId: removing.tenantId, reason }), () => setRemoving(null))} />}
      {fees && <Fees tiers={r.tiers} onClose={() => setFees(false)} submit={(tiers) => runForm(run, saveResellerFees({ tiers }), () => setFees(false))} />}
    </>
  );
}

const whole = (v: string) => v.replace(/[^0-9]/g, "");

function EditReseller({ row, businesses, onClose, submit }: { row: Row | null; businesses: { id: string; name: string }[]; onClose: () => void; submit: (v: Parameters<typeof saveReseller>[0]) => Promise<FormError> }) {
  const [tenantId, setTenantId] = useState(row?.tenantId ?? "");
  const [name, setName] = useState(row?.name ?? "");
  const [level, setLevel] = useState<Row["level"]>(row?.level ?? "reseller");
  const [maxCustomers, setMax] = useState(String(row?.maxCustomers ?? 500));
  const [maxOwed, setOwed] = useState(String(row?.maxOwedCredits ?? 0));
  const [active, setActive] = useState(row?.active ?? true);
  const [code, setCode] = useState("");
  const raising = Number(maxOwed || 0) > (row?.maxOwedCredits ?? 0);
  const go = () => !tenantId ? Promise.resolve({ error: "Choose the business.", field: "tenantId" })
    : raising && !/^\d{6}$/.test(code) ? Promise.resolve({ error: "Enter the 6-digit code your authenticator app shows now.", field: "code" })
    : submit({ tenantId, name: name.trim(), level, maxCustomers: Number(maxCustomers || 0), maxOwedCredits: Number(maxOwed || 0), active, ...(raising ? { code } : {}) });
  return (
    <FormDialog eyebrow="Resellers" title={row ? `Change ${row.name}` : "Make a reseller"} verb={row ? "Save reseller" : "Make reseller"} wide onClose={onClose} onSubmit={go}>
      <div style={FIELDS_GRID}>
        {!row && <div className="field"><label htmlFor="rs-b">Business</label><select id="rs-b" name="tenantId" className="select" value={tenantId} autoFocus
          onChange={(e) => { setTenantId(e.target.value); if (!name) setName(businesses.find((b) => b.id === e.target.value)?.name ?? ""); }}>
          <option value="">Choose a business</option>{businesses.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></div>}
        <div className="field"><label htmlFor="rs-n">Name customers see</label><input id="rs-n" name="name" className="input" maxLength={120} value={name} onChange={(e) => setName(e.target.value)} /></div>
        <div className="field"><label htmlFor="rs-l">Kind</label><select id="rs-l" className="select" value={level} onChange={(e) => setLevel(e.target.value as Row["level"])}>
          <option value="reseller">Reseller</option><option value="super_reseller">Super reseller (its customers may be resellers)</option></select></div>
        <div className="field"><label htmlFor="rs-m">Most customers</label><input id="rs-m" name="maxCustomers" className="input num" inputMode="numeric" value={maxCustomers} onChange={(e) => setMax(whole(e.target.value))} /></div>
        <div className="field"><label htmlFor="rs-o">A customer may owe up to (credits)</label><input id="rs-o" name="maxOwedCredits" className="input num" inputMode="numeric" value={maxOwed} onChange={(e) => setOwed(whole(e.target.value))} />
          <small className="muted">0 = customers can’t buy on credit. The reseller sets each customer’s limit within this.</small></div>
      </div>
      {row && <label className="check small"><input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} /> Reseller is on (off stops new customers and moving credits)</label>}
      {raising && <div className="field"><label htmlFor="rs-c">Code from your authenticator app</label>
        <input id="rs-c" name="code" className="input num" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(whole(e.target.value))} />
        <small className="muted">Needed because customers may owe more.</small></div>}
    </FormDialog>
  );
}

function AddCustomer({ reseller, businesses, onClose, submit }: { reseller: Row; businesses: { id: string; name: string }[]; onClose: () => void; submit: (id: string, reason: string) => Promise<FormError> }) {
  const [id, setId] = useState("");
  const [reason, setReason] = useState("");
  return (
    <FormDialog eyebrow={reseller.name} title="Add a customer" verb="Add customer" onClose={onClose}
      onSubmit={() => !id ? Promise.resolve({ error: "Choose the business.", field: "customerTenantId" }) : submit(id, reason.trim())}>
      <p className="small">The business will buy SMS credits from {reseller.name}. Its own credits stay its own; the reseller can only take back credits it moved in.</p>
      <div className="field"><label htmlFor="ac-b">Business</label><select id="ac-b" name="customerTenantId" className="select" value={id} autoFocus onChange={(e) => setId(e.target.value)}>
        <option value="">Choose a business</option>{businesses.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></div>
      <div className="field"><label htmlFor="ac-r">Reason</label><input id="ac-r" name="reason" className="input" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} /></div>
    </FormDialog>
  );
}

function Remove({ c, onClose, submit }: { c: ResellersConsole["customers"][number]; onClose: () => void; submit: (reason: string) => Promise<FormError> }) {
  const [reason, setReason] = useState("");
  return (
    <FormDialog eyebrow="Resellers" title={`Remove ${c.name} from its reseller?`} verb="Remove customer" danger onClose={onClose} onSubmit={() => submit(reason.trim())}>
      <p className="small">Joined {day(c.joinedAt)}.{c.owed ? ` It still owes its reseller ${n(c.owed)} credits; that stays between them.` : ""} Its credits stay with it, and it can then top up from us.</p>
      <div className="field"><label htmlFor="rm-r">Reason</label><input id="rm-r" name="reason" className="input" maxLength={500} value={reason} autoFocus onChange={(e) => setReason(e.target.value)} /></div>
    </FormDialog>
  );
}

function Fees({ tiers, onClose, submit }: { tiers: ResellersConsole["tiers"]; onClose: () => void; submit: (t: { upToCredits: number; feeCredits: number }[]) => Promise<FormError> }) {
  const [rows, setRows] = useState(tiers.length ? tiers.map((t) => ({ up: String(t.upToCredits), fee: String(t.feeCredits) })) : [{ up: "", fee: "" }]);
  const set = (i: number, k: "up" | "fee", v: string) => setRows(rows.map((r, j) => (j === i ? { ...r, [k]: whole(v) } : r)));
  return (
    <FormDialog eyebrow="Resellers" title="Monthly fee by traffic" verb="Save bands" wide onClose={onClose}
      onSubmit={() => submit(rows.filter((r) => r.up).map((r) => ({ upToCredits: Number(r.up), feeCredits: Number(r.fee || 0) })))}>
      <p className="small">Credits used in a month by the reseller and its customers. Leave every band empty for no fee.</p>
      {rows.map((r, i) => <div key={i} style={FIELDS_GRID}>
        <div className="field"><label htmlFor={`fe-u${i}`}>Up to (credits used)</label><input id={`fe-u${i}`} className="input num" inputMode="numeric" value={r.up} onChange={(e) => set(i, "up", e.target.value)} /></div>
        <div className="field"><label htmlFor={`fe-f${i}`}>Fee (credits)</label><input id={`fe-f${i}`} className="input num" inputMode="numeric" value={r.fee} onChange={(e) => set(i, "fee", e.target.value)} /></div>
      </div>)}
      {rows.length < 20 && <button type="button" className="btn ghost sm" onClick={() => setRows([...rows, { up: "", fee: "" }])}>Add a band</button>}
    </FormDialog>
  );
}
