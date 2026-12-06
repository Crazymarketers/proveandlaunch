"use client";
/**
 * Console plans and pricing view (client): plans, the unit price and operation prices, and publishing a new price
 * book version.
 */

import Link from "next/link";
import { useState } from "react";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { useRun } from "@/components/console/useRun";
import { cents, money, num } from "@/shared/format";
import { publishPrices } from "../actions";
import { THIN_MARGIN, creditSources, describeLoss, losses, margin } from "@/modules/admin/pricing-math";

type Plan = { key: string; name: string; fee: number; seats: number; credits: number; count: number };
/** What the plans page passes in. */
export type PlansProps = {
  version: number; unit: number; lastMonthCredits: number; plans: Plan[];
  ops: { key: string; name: string; description: string; credits: number; cost: number }[];
  versions: { version: number; note: string; live: boolean }[]; starts: string[];
};
type Field = "fee" | "seats" | "credits";
const FIELD_NAME: Record<Field, string> = { fee: "fee", seats: "seats", credits: "credits" };

/** Renders plans and pricing. */
export function PlansView(p: PlansProps) {
  const { run } = useRun();
  const { ask, dialog } = useConfirm();
  const [d, setD] = useState<Record<string, Partial<Record<Field, string>>>>({});
  const [u, setU] = useState<string | null>(null);
  const [a, setA] = useState<Record<string, string>>({});
  const [eff, setEff] = useState(p.starts[0]);
  const [pe, setPe] = useState("");
  const unit = u != null ? parseFloat(u) || 0 : p.unit;
  const val = (pl: Plan, f: Field) => d[pl.key]?.[f] ?? String(pl[f]);
  const opVal = (o: PlansProps["ops"][number]) => a[o.key] ?? String(o.credits);

  const changes: { label: string; before: number; after: string; ok: boolean }[] = [];
  for (const pl of p.plans) for (const f of ["fee", "seats", "credits"] as Field[]) {
    const v = d[pl.key]?.[f];
    if (v != null && Number(v) !== pl[f]) changes.push({ label: `${pl.name} ${FIELD_NAME[f]}`, before: pl[f], after: v, ok: v !== "" && Number(v) > 0 });
  }
  if (u != null && unit !== p.unit) changes.push({ label: "Credit price", before: p.unit, after: u, ok: unit > 0 });
  for (const o of p.ops) { const v = a[o.key]; if (v != null && parseFloat(v) !== o.credits) changes.push({ label: o.name, before: o.credits, after: v, ok: parseFloat(v) > 0 }); }

  // What each operation earns per way of buying credits, after Stripe, with the edits applied (pricing review 2026-12-05).
  const draftPlans = p.plans.map((pl) => ({ key: pl.key, name: pl.name, fee: Number(val(pl, "fee")) || 0, credits: Number(val(pl, "credits")) || 0 }));
  const draftOps = p.ops.map((o) => ({ key: o.key, name: o.name, credits: parseFloat(opVal(o)) || 0, cost: o.cost }));
  const sources = creditSources(unit, draftPlans);
  const lost = losses(unit, draftPlans, draftOps);
  const pct = (m: number | null) => (m == null ? "Free" : `${Math.round(m * 100)}%`);
  const tone = (m: number | null) => (m == null ? "" : m < 0 ? "bad" : m < THIN_MARGIN ? "warn" : "ok");

  const edit = (pl: Plan, f: Field) => (e: React.ChangeEvent<HTMLInputElement>) => { setD({ ...d, [pl.key]: { ...d[pl.key], [f]: e.target.value.replace(/[^0-9]/g, "") } }); setPe(""); };
  const discard = () => { setD({}); setU(null); setA({}); setPe(""); };
  const publish = () => {
    const bad = changes.find((c) => !c.ok);
    if (bad) return setPe(`Enter more than 0 for ${bad.label}.`);
    const next = `v${p.version + 1}`;
    const warn = lost.length ? ` These lose money: ${lost.slice(0, 6).map(describeLoss).join(", ")}${lost.length > 6 ? ` and ${lost.length - 6} more` : ""}. Publishing accepts that loss.` : "";
    ask({ title: `Publish price book ${next}?`, description: changes.map((c) => `${c.label}: ${c.before} → ${c.after}`).join(". ") + `. Starts ${eff === "Today" ? "today" : eff}. Every owner is told.` + warn,
      verb: "Publish prices", needReason: true, typeToConfirm: next },
    (reason) => run(publishPrices({
      plans: Object.fromEntries(Object.entries(d).map(([k, v]) => [k, Object.fromEntries(Object.entries(v).filter(([, x]) => x !== "").map(([f, x]) => [f, Number(x)]))])),
      unit: u != null ? unit : undefined, ops: Object.fromEntries(Object.entries(a).map(([k, v]) => [k, parseFloat(v)])), starts: eff, reason, typed: next,
      acceptLosses: lost.length > 0,
    }), { onOk: discard }));
  };

  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">Price book</span><h1 className="display d-m">Plans &amp; pricing</h1>
        <p className="lede">What each plan costs and includes. Nothing changes for a business until you publish.</p></div>
        <div className="ph-r"><Link className="btn ghost" href="/console/plans/providers">Provider costs</Link><Link className="btn ghost" href="/console/plans/credits">View credit balances</Link></div></div>

      {p.plans.length ? (
        <div className="tbl-wrap" role="region" aria-label="Plans" tabIndex={0}><table className="tbl"><thead><tr><th>Plan</th><th>Monthly fee, $</th><th>Seats</th><th>Included credits</th><th className="r">Businesses</th><th className="r">Monthly revenue</th></tr></thead><tbody>
          {p.plans.map((pl) => (
            <tr key={pl.key}><td className="nm">{pl.name}</td>
              <td><input className="input num" style={{ width: 120 }} inputMode="numeric" autoComplete="off" aria-label={`${pl.name} monthly fee`} value={val(pl, "fee")} onChange={edit(pl, "fee")} /></td>
              <td><input className="input num" style={{ width: 110 }} inputMode="numeric" autoComplete="off" aria-label={`${pl.name} seats`} value={val(pl, "seats")} onChange={edit(pl, "seats")} /></td>
              <td><input className="input num" style={{ width: 130 }} inputMode="numeric" autoComplete="off" aria-label={`${pl.name} included credits`} value={val(pl, "credits")} onChange={edit(pl, "credits")} /></td>
              <td className="r num">{pl.count}</td><td className="r num">{money(pl.count * (Number(val(pl, "fee")) || 0))}</td></tr>))}
        </tbody></table></div>
      ) : (
        <section className="panel empty"><h2 className="h2">No plans yet</h2><span className="small">Plans appear here once the first price book is loaded.</span></section>
      )}

      <div className="row between"><h2 className="h2">Credit price</h2></div>
      <section className="panel pad row between">
        <div className="field" style={{ width: 200 }}><label htmlFor="up">Price of 1 credit, $</label>
          <input id="up" className="input num" inputMode="decimal" autoComplete="off" value={u ?? String(p.unit)} onChange={(e) => { setU(e.target.value.replace(/[^0-9.]/g, "")); setPe(""); }} /></div>
        <span className="small muted" style={{ maxWidth: 420 }}>Last month’s {num(p.lastMonthCredits)} credits would bring in {money(p.lastMonthCredits * unit)}.</span>
      </section>

      <h2 className="h2">Credits per action</h2>
      <div className="tbl-wrap" role="region" aria-label="Credits per action" tabIndex={0}><table className="tbl"><thead><tr><th>Action</th><th>Credits</th><th className="r">Business pays</th><th className="r">We pay</th><th>Margin at list price</th></tr></thead><tbody>
        {p.ops.map((o) => {
          const n = parseFloat(opVal(o)) || 0, pay = n * unit, m = pay ? Math.round(((pay - o.cost) / pay) * 100) : 0;
          return (<tr key={o.key}><td className="nm">{o.name}<small>{o.description}</small></td>
            <td><input className="input num" style={{ width: 110 }} inputMode="decimal" autoComplete="off" aria-label={`Credits for ${o.name}`} value={opVal(o)} onChange={(e) => { setA({ ...a, [o.key]: e.target.value.replace(/[^0-9.]/g, "") }); setPe(""); }} /></td>
            <td className="r num">{cents(pay)}</td><td className="r num">{cents(o.cost)}</td><td><span className={"st " + (m >= 50 ? "ok" : m >= 20 ? "warn" : "bad")}>{pay ? `${m}%` : "Free"}</span></td></tr>);
        })}
      </tbody></table></div>

      <div className="row between"><h2 className="h2">Margin by plan</h2><span className="small muted">What we keep per credit after Stripe, minus what the partners charge us</span></div>
      {lost.length > 0 && <p className="small" role="alert"><span className="st bad">Loss</span> {lost.length === 1 ? "This price loses" : "These prices lose"} money: {lost.slice(0, 4).map(describeLoss).join(", ")}{lost.length > 4 ? ` and ${lost.length - 4} more` : ""}.</p>}
      <div className="tbl-wrap" role="region" aria-label="Margin by plan" tabIndex={0}><table className="tbl"><thead><tr><th>Action</th>
        {sources.map((x) => <th key={x.key} className="r">{x.name}<small>{(x.net * 100).toFixed(2)}¢ a credit</small></th>)}</tr></thead><tbody>
        {draftOps.map((o) => (<tr key={o.key}><td className="nm">{o.name}</td>
          {sources.map((x) => { const m = margin(o, x); return <td key={x.key} className="r"><span className={"st " + tone(m)}>{pct(m)}</span></td>; })}</tr>))}
      </tbody></table></div>

      {changes.length > 0 && (
        <div className="draft" role="status"><b>{changes.length} {changes.length === 1 ? "change" : "changes"} not published</b><span className="sp"></span>
          {pe && <span style={{ color: "#FFB59B" }} role="alert">{pe}</span>}
          {!pe && lost.length > 0 && <span style={{ color: "#FFB59B" }}>{lost.length} {lost.length === 1 ? "price loses" : "prices lose"} money</span>}
          <label className="row small">Starts <select className="select" style={{ width: 160, color: "#111" }} value={eff} onChange={(e) => setEff(e.target.value)}>{p.starts.map((s) => <option key={s}>{s}</option>)}</select></label>
          <button type="button" className="btn ghost" onClick={discard}>Discard changes</button><button type="button" className="btn lime" onClick={publish}>Publish changes</button></div>
      )}

      <section className="panel"><div className="panel-h"><h2 className="h2">Published versions</h2></div><div className="list">
        {p.versions.map((v) => <div className="li" key={v.version}><b className="num">v{v.version}</b><span className="grow">{v.note}</span><span className={v.live ? "tag ink" : "tag"}>{v.live ? "Live" : "Replaced"}</span></div>)}
        {!p.versions.length && <div className="li"><span className="grow">Nothing published yet.</span></div>}
      </div></section>
      <p className="small muted">All prices are samples until you send real ones.</p>
      {dialog}
    </>
  );
}
