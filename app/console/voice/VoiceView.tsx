/**
 * Console Voice network view: overview, trunks, rate decks, routes and prices, numbers and customers (each business's
 * limits). Every change goes through a server action that checks `platform.voice.manage` and writes the audit log.
 */
"use client";

import { useRef, useState, type KeyboardEvent } from "react";
import Link from "next/link";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { useRun } from "@/components/console/useRun";
import type { VoiceConsole } from "@/products/voice/voice";
import * as A from "./actions";

const TABS = [["overview", "Overview"], ["trunks", "Trunks"], ["decks", "Rate decks"], ["routes", "Routes & prices"], ["numbers", "Numbers"], ["customers", "Customers"]] as const;
type Tab = (typeof TABS)[number][0];

const KIND_LABEL: Record<string, string> = { direct_telco: "Direct telco", local_partner: "Licensed local partner", carrier_wholesale: "Carrier wholesale", wholesale_az: "Wholesale A–Z", backup: "Backup carrier" };
const STATUS_TAG: Record<string, string> = { live: "ok", testing: "warn", draft: "", paused: "bad", retired: "", pending: "warn", replaced: "", rejected: "bad", free: "ok", in_use: "", reserved: "warn" };
const STRATEGY_LABEL: Record<string, string> = { least_cost: "Least cost", best_quality: "Best answer rate", fixed: "Fixed order" };
const split = (s: string) => s.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
const today = () => new Date().toISOString().slice(0, 10);

/** Renders the Voice network page. */
export function VoiceView(p: VoiceConsole) {
  const [tab, setTab] = useState<Tab>("overview");
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const onKey = (e: KeyboardEvent, i: number) => {
    const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!d) return;
    const n = (i + d + TABS.length) % TABS.length;
    setTab(TABS[n][0]);
    refs.current[n]?.focus();
  };
  const { ask, dialog } = useConfirm();
  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">Voice</span><h1 className="display d-m">Voice network</h1>
        <p className="lede">Our own connections to telcos and carriers, what they charge us, how calls are routed and what customers pay. Businesses never see these names or costs.</p></div></div>
      <div className="kpis k4">{p.kpis.map(([l, v, d]) => <div className="kpi" key={l}><span className="eyebrow">{l}</span><b className="num">{v}</b><span className="delta">{d}</span></div>)}</div>
      <div className="tabs" role="tablist" aria-label="Voice network sections">
        {TABS.map(([k, l], i) => (
          <button key={k} ref={(el) => { refs.current[i] = el; }} type="button" id={`tab-${k}`} role="tab" aria-selected={tab === k} aria-controls={`panel-${k}`}
            tabIndex={tab === k ? 0 : -1} className={"tab" + (tab === k ? " on" : "")} onClick={() => setTab(k)} onKeyDown={(e) => onKey(e, i)}>{l}</button>))}
      </div>
      <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`} className="stack" style={{ gap: 24 }}>
        {tab === "overview" && <Overview p={p} go={setTab} />}
        {tab === "trunks" && <Trunks p={p} ask={ask} />}
        {tab === "decks" && <Decks p={p} ask={ask} />}
        {tab === "routes" && <Routes p={p} />}
        {tab === "numbers" && <Numbers p={p} ask={ask} />}
        {tab === "customers" && <Customers p={p} />}
      </div>
      {dialog}
    </>
  );
}

type Ask = ReturnType<typeof useConfirm>["ask"];

function Empty({ title, line, action }: { title: string; line: string; action?: React.ReactNode }) {
  return <section className="panel empty"><h2 className="h2">{title}</h2><span className="small">{line}</span>{action}</section>;
}

/** Where to start, and the route tester. */
function Overview({ p, go }: { p: VoiceConsole; go: (t: Tab) => void }) {
  const { run } = useRun();
  const [num, setNum] = useState("");
  const [err, setErr] = useState("");
  const [res, setRes] = useState<{ message: string; rule: { prefix: string; strategy: string } | null; plan: { name: string; cost: string }[] } | null>(null);
  const test = async () => {
    setErr(""); setRes(null);
    const e = await run(A.testRoute({ e164: num }), { onOk: (r) => setRes({ message: r.message, ...(r.data as { rule: null; plan: [] }) }) });
    if (e) setErr(e);
  };
  const steps: [string, boolean, Tab][] = [
    ["Add a trunk to a telco or carrier", p.trunks.length > 0, "trunks"],
    ["Upload and accept its rate deck", p.trunks.some((t) => t.deck !== "No live deck"), "decks"],
    ["Add exchange rates for non-dollar decks", p.fx.length > 0, "routes"],
    ["Set customer prices", p.lists.some((l) => l.prices > 0), "routes"],
    ["Add numbers", (p.numberCounts.free ?? 0) + (p.numberCounts.in_use ?? 0) > 0, "numbers"],
    ["Set each business’s limits", p.customers.length > 0, "customers"],
  ];
  return (
    <div className="split even">
      <section className="panel"><div className="panel-h"><h2 className="h2">Set up the network</h2></div><div className="list">
        {steps.map(([l, done, t]) => <div className="li" key={l}><span className="grow"><b className="small">{l}</b></span>
          {done ? <span className="st ok">Done</span> : <button type="button" className="btn ghost sm" onClick={() => go(t)}>Open {TABS.find(([k]) => k === t)?.[1]}</button>}</div>)}
      </div></section>
      <section className="panel"><div className="panel-h"><h2 className="h2">Test a route</h2><span className="small muted">Which trunks a call would try, cheapest first</span></div>
        <div className="pad stack">
          <div className="field"><label htmlFor="rt">Number to call</label><input id="rt" className="input num" inputMode="tel" autoComplete="off" placeholder="+2348031234567" value={num} onChange={(e) => setNum(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") test(); }} /></div>
          {err && <p className="small" role="alert">{err}</p>}
          <div><button type="button" className="btn lime" onClick={test}>Test route</button></div>
          {res && <div role="status"><b className="small">{res.message}</b>{res.rule && <p className="tiny muted">Rule for {res.rule.prefix}: {STRATEGY_LABEL[res.rule.strategy]}</p>}
            <ol className="list">{res.plan.map((x, i) => <li className="li" key={x.name}><span className="grow small">{i + 1}. {x.name}</span><span className="num small">{x.cost}/min</span></li>)}</ol></div>}
        </div></section>
    </div>
  );
}

const BLANK_TRUNK = { id: "", name: "", kind: "direct_telco", countries: "", hosts: "", auth: "ip", username: "", secret: "", codecs: "PCMA, PCMU", channels: "30", note: "" };

/** Trunks: add, edit and move through draft → testing → live. */
function Trunks({ p, ask }: { p: VoiceConsole; ask: Ask }) {
  const { run } = useRun();
  const [f, setF] = useState<typeof BLANK_TRUNK | null>(null);
  const [err, setErr] = useState("");
  const set = (k: keyof typeof BLANK_TRUNK, v: string) => { setF((x) => x && { ...x, [k]: v }); setErr(""); };
  const edit = (t: VoiceConsole["trunks"][number]) => setF({ id: t.id, name: t.name, kind: t.kind, countries: t.countries.join(", "), hosts: t.hosts.join(", "), auth: t.auth, username: t.username ?? "", secret: "", codecs: t.codecs.join(", "), channels: String(t.channels), note: t.note });
  const save = async () => {
    if (!f) return;
    const e = await run(A.saveTrunk({ id: f.id || undefined, name: f.name, kind: f.kind as "backup", countries: split(f.countries), hosts: split(f.hosts), auth: f.auth as "ip", username: f.username || null, secret: f.secret || undefined, codecs: split(f.codecs).map((c) => c.toUpperCase()) as "PCMA"[], channels: Number(f.channels) || 0, note: f.note }),
      { onOk: () => setF(null) });
    if (e) setErr(e);
  };
  const move = (t: VoiceConsole["trunks"][number], status: "testing" | "live" | "paused" | "retired", verb: string) =>
    ask({ title: `${verb} ${t.name}?`, description: status === "live" ? "Calls start using this trunk on its next routing lookup." : status === "paused" ? "Calls stop using this trunk and fail over to the next one." : status === "retired" ? "The trunk is hidden and never used again. Its numbers stay where they are." : "Only test calls from the console use it.", verb, danger: status === "paused" || status === "retired", needReason: true },
      (reason) => run(A.setTrunkStatus({ id: t.id, status, reason })));
  return (<>
    <div className="row between"><p className="small muted">A trunk is one connection to a telco or carrier. Direct telco connections cost least; keep a wholesale or backup trunk for fail-over.</p>
      {!f && <button type="button" className="btn lime" onClick={() => setF({ ...BLANK_TRUNK })}>Add trunk</button>}</div>
    {f && (
      <section className="panel"><div className="panel-h"><h2 className="h2">{f.id ? `Edit ${f.name}` : "Add trunk"}</h2></div><div className="pad stack">
        <div className="g2">
          <div className="field"><label htmlFor="t1">Name</label><input id="t1" className="input" maxLength={80} autoComplete="off" value={f.name} onChange={(e) => set("name", e.target.value)} /></div>
          <div className="field"><label htmlFor="t2">Kind</label><select id="t2" className="select" value={f.kind} onChange={(e) => set("kind", e.target.value)}>{Object.entries(KIND_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></div>
          <div className="field"><label htmlFor="t3">Countries</label><input id="t3" className="input" autoComplete="off" placeholder="NG, GB (ZZ for worldwide)" value={f.countries} onChange={(e) => set("countries", e.target.value)} /></div>
          <div className="field"><label htmlFor="t4">SIP addresses</label><input id="t4" className="input num" autoComplete="off" spellCheck={false} placeholder="196.0.0.10:5060" value={f.hosts} onChange={(e) => set("hosts", e.target.value)} /></div>
          <div className="field"><label htmlFor="t5">How we sign in</label><select id="t5" className="select" value={f.auth} onChange={(e) => set("auth", e.target.value)}><option value="ip">By our IP address</option><option value="digest">Username and password</option></select></div>
          <div className="field"><label htmlFor="t6">Calls at once</label><input id="t6" className="input num" inputMode="numeric" autoComplete="off" value={f.channels} onChange={(e) => set("channels", e.target.value.replace(/\D/g, ""))} /></div>
          {f.auth === "digest" && <>
            <div className="field"><label htmlFor="t7">Username</label><input id="t7" className="input" autoComplete="off" spellCheck={false} value={f.username} onChange={(e) => set("username", e.target.value)} /></div>
            <div className="field"><label htmlFor="t8">Password</label><input id="t8" className="input" type="password" autoComplete="new-password" placeholder={f.id ? "Leave empty to keep the saved one" : ""} value={f.secret} onChange={(e) => set("secret", e.target.value)} /></div>
          </>}
          <div className="field"><label htmlFor="t9">Codecs</label><input id="t9" className="input" autoComplete="off" value={f.codecs} onChange={(e) => set("codecs", e.target.value)} /></div>
          <div className="field"><label htmlFor="t10">Contract and licence notes</label><input id="t10" className="input" maxLength={2000} autoComplete="off" value={f.note} onChange={(e) => set("note", e.target.value)} /></div>
        </div>
        {err && <p className="small" role="alert">{err}</p>}
        <div className="row"><button type="button" className="btn lime" onClick={save}>Save trunk</button><button type="button" className="btn ghost" onClick={() => { setF(null); setErr(""); }}>Cancel</button></div>
      </div></section>
    )}
    {p.trunks.length ? (
      <div className="tbl-wrap" role="region" aria-label="Trunks" tabIndex={0}><table className="tbl"><thead><tr><th>Trunk</th><th>Kind</th><th>Countries</th><th className="r">Calls at once</th><th>Rate deck</th><th>Status</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>
        {p.trunks.map((t) => (
          <tr key={t.id}><td><b className="small">{t.name}</b><small className="muted num">{t.hosts.join(", ")}{t.hasSecret ? " · password saved" : ""}</small></td><td className="small">{KIND_LABEL[t.kind]}</td>
            <td className="small">{t.countries.join(", ") || "—"}</td><td className="r num">{t.channels}</td><td className="small">{t.deck}</td>
            <td><span className={"st " + (STATUS_TAG[t.status] ?? "")}>{t.status}</span></td>
            <td className="acts"><button type="button" className="btn ghost sm" onClick={() => edit(t)} aria-label={`Edit ${t.name}`}>Edit</button>
              {t.status === "draft" && <button type="button" className="btn ghost sm" onClick={() => move(t, "testing", "Start testing")}>Start testing</button>}
              {(t.status === "testing" || t.status === "paused") && <button type="button" className="btn sm" onClick={() => move(t, "live", "Put live")}>Put live</button>}
              {t.status === "live" && <button type="button" className="btn ghost sm" onClick={() => move(t, "paused", "Pause")}>Pause</button>}
              {t.status !== "live" && <button type="button" className="btn ghost sm" onClick={() => move(t, "retired", "Retire")}>Retire</button>}</td></tr>))}
      </tbody></table></div>
    ) : !f && <Empty title="No trunks yet" line="Add the first connection to a telco or carrier. It starts as a draft and carries no calls until you put it live." />}
  </>);
}

/** Rate decks: upload a carrier's file, review the change, accept or reject. */
function Decks({ p, ask }: { p: VoiceConsole; ask: Ask }) {
  const { run } = useRun();
  const [f, setF] = useState({ trunkId: p.trunks[0]?.id ?? "", currency: "USD", startsAt: today() });
  const [file, setFile] = useState<File | null>(null);
  const [err, setErr] = useState("");
  const [problems, setProblems] = useState<{ line: number; message: string }[]>([]);
  const upload = async () => {
    setErr(""); setProblems([]);
    if (!file) { setErr("Choose the carrier’s rate file."); return; }
    if (file.size > 1_900_000) { setErr("That file is over 1.9 MB. Split it and upload each part."); return; }
    const csv = await file.text();
    const r = await A.uploadRateDeck({ ...f, fileName: file.name, csv }).catch(() => null);
    if (!r) { setErr("That didn’t go through. Nothing was loaded. Try again."); return; }
    if (!r.ok) { setErr(r.error); setProblems((r as { errors?: { line: number; message: string }[] }).errors ?? []); return; }
    await run(Promise.resolve(r));
    setFile(null);
  };
  const decide = (d: VoiceConsole["decks"][number], accept: boolean) =>
    ask({ title: accept ? `Make this deck live for ${d.trunk}?` : "Reject this deck?", description: accept ? `Its ${d.rows} prices replace the trunk’s current deck for routing and margin checks.` : "Its prices are removed. Ask the carrier for a corrected file.", verb: accept ? "Make live" : "Reject deck", danger: !accept, needReason: true },
      (reason) => run(A.decideRateDeck({ deckId: d.id, accept, reason })));
  if (!p.trunks.length) return <Empty title="Add a trunk first" line="A rate deck belongs to one trunk. Add the trunk, then upload its prices here." />;
  return (<>
    <section className="panel"><div className="panel-h"><h2 className="h2">Upload a rate deck</h2><span className="small muted">CSV with a prefix (or dial code) column and a price (or rate) column, per minute</span></div><div className="pad stack">
      <div className="g2">
        <div className="field"><label htmlFor="d1">Trunk</label><select id="d1" className="select" value={f.trunkId} onChange={(e) => setF({ ...f, trunkId: e.target.value })}>{p.trunks.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></div>
        <div className="field"><label htmlFor="d2">Currency of the prices</label><input id="d2" className="input" maxLength={3} autoComplete="off" value={f.currency} onChange={(e) => setF({ ...f, currency: e.target.value.toUpperCase() })} /></div>
        <div className="field"><label htmlFor="d3">Prices start on</label><input id="d3" className="input" type="date" value={f.startsAt} onChange={(e) => setF({ ...f, startsAt: e.target.value })} /></div>
        <div className="field"><label htmlFor="d4">Rate file</label><input id="d4" className="input" type="file" accept=".csv,.txt,text/csv" onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></div>
      </div>
      {err && <div role="alert"><p className="small">{err}</p>{problems.length > 0 && <ul className="tiny">{problems.map((x) => <li key={`${x.line}-${x.message}`}>{x.line ? `Line ${x.line}: ` : ""}{x.message}</li>)}</ul>}</div>}
      <div><button type="button" className="btn lime" onClick={upload}>Check and upload</button></div>
    </div></section>
    {p.decks.length ? (
      <div className="tbl-wrap" role="region" aria-label="Rate decks" tabIndex={0}><table className="tbl"><thead><tr><th>Trunk</th><th>File</th><th className="r">Prices</th><th>Currency</th><th>Starts</th><th>Status</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>
        {p.decks.map((d) => <tr key={d.id}><td className="small">{d.trunk}</td><td className="small">{d.fileName || "—"}</td><td className="r num">{d.rows}</td><td className="num">{d.currency}</td><td className="num small">{d.startsAt}</td>
          <td><span className={"st " + (STATUS_TAG[d.status] ?? "")}>{d.status}</span></td>
          <td className="acts">{d.status === "pending" && <><button type="button" className="btn sm" onClick={() => decide(d, true)}>Make live</button><button type="button" className="btn ghost sm" onClick={() => decide(d, false)}>Reject</button></>}</td></tr>)}
      </tbody></table></div>
    ) : <Empty title="No rate decks yet" line="Upload the price file each carrier sends you. It’s checked line by line and waits for you to accept it." />}
  </>);
}

/** Route rules, exchange rates, customer price lists and prices. */
function Routes({ p }: { p: VoiceConsole }) {
  const { run, fire } = useRun();
  const [rule, setRule] = useState({ prefix: "", strategy: "least_cost", order: [] as string[], excluded: [] as string[] });
  const [fx, setFx] = useState({ currency: "NGN", usdPerUnit: "", asOf: today() });
  const [list, setList] = useState({ name: "", currency: "USD", isDefault: false });
  const [price, setPrice] = useState({ prefix: "", destination: "", sell: "" });
  const [errs, setErrs] = useState<Record<string, string>>({});
  const go = async (k: string, pr: Parameters<typeof run>[0], reset: () => void) => { setErrs((e) => ({ ...e, [k]: "" })); const e = await run(pr, { onOk: reset }); if (e) setErrs((x) => ({ ...x, [k]: e })); };
  const toggle = (k: "order" | "excluded", id: string) => setRule((r) => ({ ...r, [k]: r[k].includes(id) ? r[k].filter((x) => x !== id) : [...r[k], id] }));
  return (<>
    <div className="split even">
      <section className="panel"><div className="panel-h"><h2 className="h2">Route rules</h2><span className="small muted">Without a rule, calls try the 3 cheapest live trunks</span></div><div className="pad stack">
        <div className="g2">
          <div className="field"><label htmlFor="r1">Prefix</label><input id="r1" className="input num" inputMode="numeric" autoComplete="off" placeholder="234803" value={rule.prefix} onChange={(e) => setRule({ ...rule, prefix: e.target.value })} /></div>
          <div className="field"><label htmlFor="r2">Pick trunks by</label><select id="r2" className="select" value={rule.strategy} onChange={(e) => setRule({ ...rule, strategy: e.target.value })}>{Object.entries(STRATEGY_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></div>
        </div>
        {p.trunks.length > 0 && <fieldset className="stack"><legend className="small">{rule.strategy === "fixed" ? "Trunks to try, in the order you tick them" : "Never use"}</legend>
          <div className="opts">{p.trunks.map((t) => { const k = rule.strategy === "fixed" ? "order" : "excluded"; const on = rule[k].includes(t.id); return (
            <button key={t.id} type="button" className={"opt" + (on ? " on" : "")} aria-pressed={on} onClick={() => toggle(k, t.id)}><b className="small">{t.name}</b>{on && k === "order" && <span className="tiny">#{rule.order.indexOf(t.id) + 1}</span>}</button>); })}</div></fieldset>}
        {errs.rule && <p className="small" role="alert">{errs.rule}</p>}
        <div><button type="button" className="btn lime" onClick={() => go("rule", A.setRouteRule({ prefix: rule.prefix, strategy: rule.strategy as "fixed", trunkOrder: rule.strategy === "fixed" ? rule.order : [], excluded: rule.strategy === "fixed" ? [] : rule.excluded }), () => setRule({ prefix: "", strategy: "least_cost", order: [], excluded: [] }))}>Save rule</button></div>
        {p.rules.length > 0 && <div className="list">{p.rules.map((r) => <div className="li" key={r.prefix}><span className="grow"><b className="small num">{r.prefix}</b><small>{STRATEGY_LABEL[r.strategy]}{r.strategy === "fixed" ? ` · ${r.order}` : r.excluded !== "—" ? ` · never ${r.excluded}` : ""}</small></span>
          <button type="button" className="btn ghost sm" onClick={() => fire(A.removeRouteRule({ prefix: r.prefix }))}>Remove rule</button></div>)}</div>}
      </div></section>
      <section className="panel"><div className="panel-h"><h2 className="h2">Exchange rates</h2><span className="small muted">US dollars for one unit, so decks in any currency compare</span></div><div className="pad stack">
        <div className="g2">
          <div className="field"><label htmlFor="f1">Currency</label><input id="f1" className="input" maxLength={3} autoComplete="off" value={fx.currency} onChange={(e) => setFx({ ...fx, currency: e.target.value.toUpperCase() })} /></div>
          <div className="field"><label htmlFor="f2">US dollars for 1 {fx.currency || "unit"}</label><input id="f2" className="input num" inputMode="decimal" autoComplete="off" placeholder="0.00065" value={fx.usdPerUnit} onChange={(e) => setFx({ ...fx, usdPerUnit: e.target.value })} /></div>
          <div className="field"><label htmlFor="f3">Date of the rate</label><input id="f3" className="input" type="date" value={fx.asOf} onChange={(e) => setFx({ ...fx, asOf: e.target.value })} /></div>
        </div>
        {errs.fx && <p className="small" role="alert">{errs.fx}</p>}
        <div><button type="button" className="btn lime" onClick={() => go("fx", A.setFxRate(fx), () => setFx({ ...fx, usdPerUnit: "" }))}>Save rate</button></div>
        {p.fx.length > 0 ? <div className="list">{p.fx.map((r) => <div className="li" key={r.currency}><span className="grow num small">1 {r.currency}</span><span className="num small">{r.rate}</span><small className="muted">{r.asOf}</small></div>)}</div>
          : <p className="small muted">No rates yet. Trunks priced in other currencies aren’t used until their rate is here.</p>}
      </div></section>
    </div>
    <section className="panel"><div className="panel-h"><h2 className="h2">Customer prices</h2><span className="small muted">Per minute. A price must beat every trunk a call could fail over to.</span></div><div className="pad stack">
      <div className="row" role="group" aria-label="Price lists">
        {p.lists.map((l) => <Link key={l.id} className={"btn sm " + (p.list?.id === l.id ? "" : "ghost")} href={`/console/voice?list=${l.id}`} aria-current={p.list?.id === l.id ? "page" : undefined}>{l.name} · {l.currency}{l.isDefault ? " · default" : ""}</Link>)}
      </div>
      <div className="g2">
        <div className="field"><label htmlFor="l1">New list name</label><input id="l1" className="input" maxLength={80} autoComplete="off" value={list.name} onChange={(e) => setList({ ...list, name: e.target.value })} /></div>
        <div className="field"><label htmlFor="l2">Currency</label><input id="l2" className="input" maxLength={3} autoComplete="off" value={list.currency} onChange={(e) => setList({ ...list, currency: e.target.value.toUpperCase() })} /></div>
      </div>
      <label className="row small"><input type="checkbox" checked={list.isDefault} onChange={(e) => setList({ ...list, isDefault: e.target.checked })} /> Default list for this currency</label>
      {errs.list && <p className="small" role="alert">{errs.list}</p>}
      <div><button type="button" className="btn ghost" onClick={() => go("list", A.savePriceList(list), () => setList({ name: "", currency: "USD", isDefault: false }))}>Add price list</button></div>
      {p.list ? (<>
        <h3 className="h2">{p.list.name}</h3>
        <div className="g2">
          <div className="field"><label htmlFor="p1">Prefix</label><input id="p1" className="input num" inputMode="numeric" autoComplete="off" placeholder="234" value={price.prefix} onChange={(e) => setPrice({ ...price, prefix: e.target.value })} /></div>
          <div className="field"><label htmlFor="p2">Destination</label><input id="p2" className="input" maxLength={120} autoComplete="off" placeholder="Nigeria" value={price.destination} onChange={(e) => setPrice({ ...price, destination: e.target.value })} /></div>
          <div className="field"><label htmlFor="p3">Price a minute ({p.list.currency})</label><input id="p3" className="input num" inputMode="decimal" autoComplete="off" placeholder="0.09" value={price.sell} onChange={(e) => setPrice({ ...price, sell: e.target.value })} /></div>
        </div>
        {errs.price && <p className="small" role="alert">{errs.price}</p>}
        <div><button type="button" className="btn lime" onClick={() => go("price", A.setPrice({ listId: p.list!.id, ...price }), () => setPrice({ prefix: "", destination: "", sell: "" }))}>Set price</button></div>
        {p.list.prices.length ? <div className="tbl-wrap" role="region" aria-label={`Prices on ${p.list.name}`} tabIndex={0}><table className="tbl"><thead><tr><th>Prefix</th><th>Destination</th><th className="r">Per minute</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>
          {p.list.prices.map((x) => <tr key={x.prefix}><td className="num">{x.prefix}</td><td className="small">{x.destination || "—"}</td><td className="r num">{x.sell}</td>
            <td className="acts"><button type="button" className="btn ghost sm" aria-label={`Remove ${x.prefix}`} onClick={() => fire(A.removePrice({ listId: p.list!.id, prefix: x.prefix }))}>Remove</button></td></tr>)}
        </tbody></table></div> : <p className="small muted">No prices on this list yet.</p>}
      </>) : <p className="small muted">Add a price list to start selling minutes.</p>}
    </div></section>
  </>);
}

/** Numbers we hold: add a block from a carrier, assign to a business, take back. */
function Numbers({ p, ask }: { p: VoiceConsole; ask: Ask }) {
  const { run } = useRun();
  const [f, setF] = useState({ trunkId: p.trunks[0]?.id ?? "", country: "NG", kind: "mobile", currency: "NGN", monthlyCost: "", numbers: "" });
  const [err, setErr] = useState("");
  const [assign, setAssign] = useState<Record<string, string>>({});
  const add = async () => { setErr(""); const e = await run(A.addNumbers({ ...f, kind: f.kind as "mobile" }), { onOk: () => setF({ ...f, numbers: "" }) }); if (e) setErr(e); };
  const give = (n: VoiceConsole["numbers"][number]) => {
    const tenantId = assign[n.id];
    const b = p.businesses.find((x) => x.id === tenantId);
    if (!b) return;
    ask({ title: `Give ${n.e164} to ${b.name}?`, description: "They can call from it and receive calls on it straight away.", verb: "Assign number", needReason: true }, (reason) => run(A.assignNumber({ id: n.id, tenantId, reason })));
  };
  const back = (n: VoiceConsole["numbers"][number]) => ask({ title: `Take ${n.e164} back from ${n.business}?`, description: "Calls to it stop reaching them. It becomes free for another business.", verb: "Take back", danger: true, needReason: true },
    (reason) => run(A.assignNumber({ id: n.id, tenantId: null, reason })));
  if (!p.trunks.length) return <Empty title="Add a trunk first" line="Every number comes from a carrier. Add its trunk, then add the numbers here." />;
  return (<>
    <section className="panel"><div className="panel-h"><h2 className="h2">Add numbers</h2><span className="small muted">One per line, with the country code</span></div><div className="pad stack">
      <div className="g2">
        <div className="field"><label htmlFor="n1">From trunk</label><select id="n1" className="select" value={f.trunkId} onChange={(e) => setF({ ...f, trunkId: e.target.value })}>{p.trunks.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select></div>
        <div className="field"><label htmlFor="n2">Country</label><input id="n2" className="input" maxLength={2} autoComplete="off" value={f.country} onChange={(e) => setF({ ...f, country: e.target.value.toUpperCase() })} /></div>
        <div className="field"><label htmlFor="n3">Kind</label><select id="n3" className="select" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}><option value="mobile">Mobile</option><option value="local">Local</option><option value="national">National</option><option value="toll_free">Toll-free</option></select></div>
        <div className="field"><label htmlFor="n4">Monthly cost to us</label><input id="n4" className="input num" inputMode="decimal" autoComplete="off" value={f.monthlyCost} onChange={(e) => setF({ ...f, monthlyCost: e.target.value })} /></div>
        <div className="field"><label htmlFor="n5">Currency</label><input id="n5" className="input" maxLength={3} autoComplete="off" value={f.currency} onChange={(e) => setF({ ...f, currency: e.target.value.toUpperCase() })} /></div>
      </div>
      <div className="field"><label htmlFor="n6">Numbers</label><textarea id="n6" className="input num" rows={4} spellCheck={false} placeholder="+2348031234567" value={f.numbers} onChange={(e) => setF({ ...f, numbers: e.target.value })} /></div>
      {err && <p className="small" role="alert">{err}</p>}
      <div><button type="button" className="btn lime" onClick={add}>Add numbers</button></div>
    </div></section>
    {p.numbers.length ? (
      <div className="tbl-wrap" role="region" aria-label="Numbers" tabIndex={0}><table className="tbl"><thead><tr><th>Number</th><th>Kind</th><th>Trunk</th><th className="r">Monthly cost</th><th>Business</th><th>Status</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>
        {p.numbers.map((n) => <tr key={n.id}><td className="num">{n.e164}</td><td className="small">{n.country} · {n.kind.replace("_", "-")}</td><td className="small">{n.trunk}</td><td className="r num">{n.cost}</td><td className="small">{n.business ?? "—"}</td>
          <td><span className={"st " + (STATUS_TAG[n.status] ?? "")}>{n.status.replace("_", " ")}</span></td>
          <td className="acts">{n.status === "free" && <>
            <label className="sr-only" htmlFor={`a-${n.id}`}>Business for {n.e164}</label>
            <select id={`a-${n.id}`} className="select" value={assign[n.id] ?? ""} onChange={(e) => setAssign({ ...assign, [n.id]: e.target.value })}><option value="">Choose a business</option>{p.businesses.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select>
            <button type="button" className="btn sm" disabled={!assign[n.id]} onClick={() => give(n)}>Assign</button></>}
            {n.status === "in_use" && <button type="button" className="btn ghost sm" onClick={() => back(n)}>Take back</button>}</td></tr>)}
      </tbody></table></div>
    ) : <Empty title="No numbers yet" line="Add the numbers you’ve bought from a carrier. Then give them to businesses." />}
  </>);
}

/** Each business's voice limits. */
function Customers({ p }: { p: VoiceConsole }) {
  const { run } = useRun();
  const blank = { tenantId: "", channels: "10", callsPerSecond: "2", dailyCap: "50", currency: "USD", countries: "", priceListId: "", predictive: false, premiumBlocked: true, reason: "" };
  const [f, setF] = useState(blank);
  const [err, setErr] = useState("");
  const pick = (id: string) => {
    const c = p.customers.find((x) => x.tenantId === id);
    setF(c ? { tenantId: id, channels: String(c.channels), callsPerSecond: String(c.callsPerSecond), dailyCap: c.cap.replace(/[^0-9.]/g, ""), currency: c.currency, countries: c.countries.join(", "), priceListId: c.priceListId ?? "", predictive: c.predictive, premiumBlocked: c.premiumBlocked, reason: "" } : { ...blank, tenantId: id });
    setErr("");
  };
  const save = async () => {
    setErr("");
    const e = await run(A.setLimits({ tenantId: f.tenantId, channels: Number(f.channels) || 0, callsPerSecond: Number(f.callsPerSecond) || 0, dailyCap: f.dailyCap, currency: f.currency, countries: split(f.countries).map((c) => c.toUpperCase()), priceListId: f.priceListId || null, predictive: f.predictive, premiumBlocked: f.premiumBlocked, reason: f.reason }),
      { onOk: () => setF(blank) });
    if (e) setErr(e);
  };
  const listName = (id: string | null) => (id ? p.lists.find((l) => l.id === id)?.name ?? "Removed list" : "Default for currency");
  return (<>
    <section className="panel"><div className="panel-h"><h2 className="h2">Set a business’s limits</h2></div><div className="pad stack">
      <div className="field"><label htmlFor="c0">Business</label><select id="c0" className="select" value={f.tenantId} onChange={(e) => pick(e.target.value)}><option value="">Choose a business</option>{p.businesses.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></div>
      {f.tenantId && <>
        <div className="g2">
          <div className="field"><label htmlFor="c1">Calls at once</label><input id="c1" className="input num" inputMode="numeric" autoComplete="off" value={f.channels} onChange={(e) => setF({ ...f, channels: e.target.value.replace(/\D/g, "") })} /></div>
          <div className="field"><label htmlFor="c2">New calls a second</label><input id="c2" className="input num" inputMode="numeric" autoComplete="off" value={f.callsPerSecond} onChange={(e) => setF({ ...f, callsPerSecond: e.target.value.replace(/\D/g, "") })} /></div>
          <div className="field"><label htmlFor="c3">Daily spend cap</label><input id="c3" className="input num" inputMode="decimal" autoComplete="off" value={f.dailyCap} onChange={(e) => setF({ ...f, dailyCap: e.target.value })} /></div>
          <div className="field"><label htmlFor="c4">Billing currency</label><input id="c4" className="input" maxLength={3} autoComplete="off" value={f.currency} onChange={(e) => setF({ ...f, currency: e.target.value.toUpperCase() })} /></div>
          <div className="field"><label htmlFor="c5">Countries they can call</label><input id="c5" className="input" autoComplete="off" placeholder="NG, GB" value={f.countries} onChange={(e) => setF({ ...f, countries: e.target.value })} /></div>
          <div className="field"><label htmlFor="c6">Price list</label><select id="c6" className="select" value={f.priceListId} onChange={(e) => setF({ ...f, priceListId: e.target.value })}><option value="">Default for their currency</option>{p.lists.map((l) => <option key={l.id} value={l.id}>{l.name} · {l.currency}</option>)}</select></div>
        </div>
        <label className="row small"><input type="checkbox" checked={f.premiumBlocked} onChange={(e) => setF({ ...f, premiumBlocked: e.target.checked })} /> Block premium-rate and satellite numbers (stops toll fraud)</label>
        <label className="row small"><input type="checkbox" checked={f.predictive} onChange={(e) => setF({ ...f, predictive: e.target.checked })} /> Allow predictive dialing (only after checking their consent records)</label>
        <div className="field"><label htmlFor="c7">Reason (saved in the audit log)</label><input id="c7" className="input" maxLength={500} autoComplete="off" value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} /></div>
        {err && <p className="small" role="alert">{err}</p>}
        <div className="row"><button type="button" className="btn lime" onClick={save}>Save limits</button><button type="button" className="btn ghost" onClick={() => setF(blank)}>Cancel</button></div>
      </>}
    </div></section>
    {p.customers.length ? (
      <div className="tbl-wrap" role="region" aria-label="Business limits" tabIndex={0}><table className="tbl"><thead><tr><th>Business</th><th className="r">Calls at once</th><th className="r">Calls a second</th><th className="r">Daily cap</th><th>Countries</th><th>Price list</th><th>Predictive</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>
        {p.customers.map((c) => <tr key={c.tenantId}><td className="small"><Link href={`/console/businesses/${c.tenantId}`}>{c.name}</Link></td><td className="r num">{c.channels}</td><td className="r num">{c.callsPerSecond}</td><td className="r num">{c.cap}</td>
          <td className="small">{c.countries.join(", ") || "Home country"}</td><td className="small">{listName(c.priceListId)}</td><td><span className={"st " + (c.predictive ? "warn" : "")}>{c.predictive ? "On" : "Off"}</span></td>
          <td className="acts"><button type="button" className="btn ghost sm" aria-label={`Change limits for ${c.name}`} onClick={() => pick(c.tenantId)}>Change</button></td></tr>)}
      </tbody></table></div>
    ) : <Empty title="No limits set yet" line="Each business starts at 10 calls at once, 2 a second and a $50 daily cap. Change them here when they need more." />}
  </>);
}
