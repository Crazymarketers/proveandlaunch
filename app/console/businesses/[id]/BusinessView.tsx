/**
 * Console business detail view (client): profile, plan, people, usage, alerts and activity, with the admin actions
 * (suspend, reactivate, delete, restore, adjust credits, change plan, create logins). Each action is checked and
 * audited on the server.
 */
"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { useRun } from "@/components/console/useRun";
import { CreateLoginDialog } from "@/components/console/CreateLoginDialog";
import type { BizStatus } from "@/platform/admin/console";
import { money, num } from "@/shared/format";
import * as A from "../../actions";
import { statusCls } from "../BusinessesView";
import { PRODUCTS, PRODUCT_INFO, type Product, type Products } from "@/platform/identity/entitlements";
import { undoCredit } from "./undo-credit";

type KV = readonly [string, string];
/** What the business detail page passes in. */
export type DetailProps = {
  b: {
    id: string; name: string; city: string; plan: string; planKey: string; owner: string; ownerId: string | null; initials: string; status: BizStatus;
    suspended: boolean; deleting: boolean; users: number; seats: number; balance: number; products: Products; fee: number;
  };
  /** Products the business has asked for from Billing, waiting for a decision. */
  requests: { id: string; product: Product; when: string }[];
  /** The industry and result the business works towards with Run. */
  runIntake: { industry: string; result: string } | null;
  /** The branded app: the owner's look (read-only here) and the platform-only domain and Powered by line. */
  brand: { appName: string | null; logo: string | null; brandColour: string; accentColour: string; customDomain: string | null; domainStatus: "none" | "pending" | "live"; poweredBy: "default" | "show" | "hide" };
  industries: { industry: string; results: string[] }[];
  month: string;
  kpis: (readonly [string, string, string])[];
  health: (readonly [string, string, string])[];
  money: KV[];
  plans: { key: string; name: string; fee: number; seats: number; credits: number }[];
  usage: { label: string; value: string; w: number }[];
  route: { label: string; value: string }[];
  people: { id: string; name: string; role: string; seen: string; mfa: string; status: string }[];
  activity: { id: string; when: string; who: string; what: string; why: string }[];
  options: { id: string; name: string }[];
  sequencers: { providerKey: string; providerName: string; own: string; lent: boolean; clientId: string | null }[];
};
type Tab = "sum" | "plan" | "use" | "usr" | "act" | "dan";
const TABS: [Tab, string][] = [["sum", "Summary"], ["plan", "Plan & seats"], ["use", "Usage"], ["usr", "People"], ["act", "Activity"], ["dan", "Access & removal"]];
const UNDO = "Undo within 8 seconds";
const personCls = (s: string) => "st " + (s === "Active" ? "ok" : s === "Invited" ? "warn" : "off");

/** Renders one business and its admin actions. */
export function BusinessView(p: DetailProps) {
  const { b } = p;
  const router = useRouter();
  const { run, fire } = useRun();
  const { ask, dialog } = useConfirm();
  const [tab, setTab] = useState<Tab>("sum");
  const [seat, setSeat] = useState<string | null>(null);
  const [seE, setSeE] = useState("");
  const [uq, setUq] = useState("");
  const [crOpen, setCrOpen] = useState(false);
  const [loginOpen, setLoginOpen] = useState(false);
  const [newOwner, setNewOwner] = useState("");
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const people = p.people.filter((x) => x.name.toLowerCase().includes(uq.trim().toLowerCase()));
  const eligible = p.people.filter((x) => x.role !== "Owner" && x.status === "Active");

  const [ri, setRi] = useState(p.runIntake ?? { industry: "", result: "" });
  const [dom, setDom] = useState(p.brand.customDomain ?? "");
  const decide = (r: DetailProps["requests"][number], approve: boolean) => {
    const name = PRODUCT_INFO[r.product].name;
    if (approve) return fire(A.decideProductRequest({ id: r.id, approve: true }));
    ask({ title: `Decline ${name} for ${b.name}?`, description: "The owner sees the request as declined and can ask again.", verb: `Decline ${name}`, danger: true, needReason: true },
      (reason) => run(A.decideProductRequest({ id: r.id, approve: false, reason })));
  };
  const domainLive = (live: boolean) => {
    if (live) return fire(A.setCustomDomainLive({ tenantId: b.id, live: true }));
    ask({ title: `Pause ${p.brand.customDomain}?`, description: "The address stops opening the branded app until you mark it live again.", verb: "Pause the address", danger: true, needReason: true },
      (reason) => run(A.setCustomDomainLive({ tenantId: b.id, live: false, reason })));
  };
  const toggleProduct = (key: Product, name: string) => {
    const on = b.products[key];
    if (!on) return fire(A.setProduct({ tenantId: b.id, product: key, on: true }));
    ask({ title: `Turn off ${name} for ${b.name}?`, description: "Their people lose those pages straight away. Their data is kept.", verb: `Turn off ${name}`, danger: true, needReason: true },
      (reason) => run(A.setProduct({ tenantId: b.id, product: key, on: false, reason })));
  };
  const suspend = () => {
    if (b.deleting) return fire(Promise.resolve({ ok: false, error: "Restore the business first" }));
    const was = b.suspended;
    ask({ title: `${was ? "Reactivate" : "Suspend"} ${b.name}?`, description: was ? "People can sign in again and paused jobs restart." : "People can’t sign in, and listening and calls stop. The owner is told why.",
      verb: was ? "Reactivate business" : "Suspend business", danger: !was, needReason: true },
    (reason) => run(A.setSuspended({ tenantId: b.id, suspend: !was, reason }), { undo: () => A.setSuspended({ tenantId: b.id, suspend: was, reason: UNDO }) }));
  };
  const del = () => {
    if (b.deleting) return fire(Promise.resolve({ ok: false, error: "It is already set to be deleted" }));
    ask({ title: `Delete ${b.name}?`, description: `${num(b.users)} people lose access now. Leads, calls and ${num(b.balance)} credits are kept for 30 days, then removed for good.`,
      verb: "Delete business", danger: true, needReason: true, typeToConfirm: b.name },
    (reason) => run(A.startDeletion({ tenantId: b.id, reason, typed: b.name }), { undo: () => A.restoreBusiness({ tenantId: b.id }) }));
  };
  const pickPlan = (pl: DetailProps["plans"][number]) => {
    if (pl.key === b.planKey) return;
    const over = b.users > pl.seats ? ` They already use ${b.users} seats, so they can’t invite anyone until that drops.` : "";
    ask({ title: `Move ${b.name} to ${pl.name}?`, description: `From ${money(b.fee)} to ${money(pl.fee)} a month, starting with the next invoice. Seat limit becomes ${pl.seats}.${over}`, verb: "Change plan", needReason: true },
      (reason) => run(A.changePlan({ tenantId: b.id, planKey: pl.key, reason }), { undo: () => A.changePlan({ tenantId: b.id, planKey: b.planKey, reason: UNDO }) }));
  };
  const saveSeats = async () => {
    const v = parseInt(seat ?? String(b.seats), 10);
    if (!v) return setSeE("Enter a number of seats, like 25.");
    if (v < b.users) return setSeE(`${b.users} people already have a seat. Enter ${b.users} or more.`);
    const err = await run(A.setSeats({ tenantId: b.id, seats: v }), { onOk: () => setSeat(null) });
    if (err) setSeE(err);
  };
  const changeOwner = () => {
    const nx = eligible.find((x) => x.id === newOwner);
    if (!nx) return;
    ask({ title: `Make ${nx.name} the owner of ${b.name}?`, description: `${b.owner} becomes a member. Only the platform can change this back.`, verb: "Change owner", danger: true, needReason: true, typeToConfirm: b.name },
      (reason) => run(A.changeOwner({ tenantId: b.id, newOwnerId: nx.id, reason, typed: b.name }), { onOk: () => setNewOwner("") }));
  };
  const onTabKey = (e: React.KeyboardEvent, i: number) => {
    const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!d) return;
    const n = (i + d + TABS.length) % TABS.length;
    setTab(TABS[n][0]);
    tabRefs.current[n]?.focus();
  };

  return (
    <>
      <nav className="crumbs" aria-label="Breadcrumb"><Link href="/console/businesses">Businesses</Link></nav>
      <div className="ph">
        <div className="row" style={{ gap: 16 }}>
          <span className="co-ini" style={{ width: 60, height: 60, fontSize: 18 }} aria-hidden="true">{b.initials}</span>
          <div className="ph-l"><h1 className="display d-m">{b.name}</h1>
            <span className="row small muted"><span className={statusCls(b.status)}>{b.status}</span>{b.city && <span>{b.city}</span>}<span>{b.plan} plan</span><span>Owner: {b.owner}</span></span></div>
        </div>
        <div className="ph-r">
          <select className="select" style={{ width: 200 }} aria-label="Choose a business" value={b.id} onChange={(e) => router.push(`/console/businesses/${e.target.value}`)}>
            {p.options.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
          </select>
          <button type="button" className="btn lime" onClick={() => setCrOpen(true)}>Adjust credits</button>
        </div>
      </div>

      {b.deleting && (
        <div className="notice alert" role="status"><span className="grow"><b>{b.name} will be deleted in 30 days.</b> Nobody can sign in. You can bring everything back until then.</span>
          <button type="button" className="btn sm" onClick={() => fire(A.restoreBusiness({ tenantId: b.id }))}>Restore business</button></div>
      )}

      <div className="kpis k4">{p.kpis.map(([l, v, d]) => <div className="kpi" key={l}><span className="eyebrow">{l}</span><b>{v}</b><span className="delta">{d}</span></div>)}</div>

      <div className="tabs" role="tablist" aria-label="Business sections">
        {TABS.map(([k, l], i) => (
          <button key={k} ref={(el) => { tabRefs.current[i] = el; }} type="button" id={`tab-${k}`} className={"tab" + (tab === k ? " on" : "")} role="tab" aria-selected={tab === k} aria-controls={`panel-${k}`}
            tabIndex={tab === k ? 0 : -1} onClick={() => setTab(k)} onKeyDown={(e) => onTabKey(e, i)}>{l}</button>
        ))}
      </div>

      <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`} className="stack" style={{ gap: 24 }}>
        {tab === "sum" && (
          <div className="split">
            <section className="panel"><div className="panel-h"><h2 className="h2">Health</h2></div><div className="pad">
              {p.health.map(([l, v, c]) => <div className="kv" key={l}><span>{l}</span><span className={c}>{v}</span></div>)}</div></section>
            <section className="panel"><div className="panel-h"><h2 className="h2">Money this month</h2></div><div className="pad">
              {p.money.map(([l, v]) => <div className="kv" key={l}><span>{l}</span><b className="num">{v}</b></div>)}</div></section>
          </div>
        )}

        {tab === "plan" && (<>
          <div className="split even">
            <section className="panel"><div className="panel-h"><h2 className="h2">Plan</h2></div><div className="pad stack"><div className="opts">
              {p.plans.map((pl) => (
                <button key={pl.key} type="button" className={"opt" + (pl.key === b.planKey ? " on" : "")} aria-pressed={pl.key === b.planKey} onClick={() => pickPlan(pl)}>
                  <b>{pl.name}</b><span className="small">{money(pl.fee)} a month</span><span className="tiny muted">{pl.seats} seats · {num(pl.credits)} credits</span></button>
              ))}</div></div></section>
            <section className="panel"><div className="panel-h"><h2 className="h2">Seats</h2></div><div className="pad stack" style={{ gap: 16 }}>
              <div><b className="num" style={{ fontSize: 26 }}>{b.users} of {b.seats}</b>
                <div className={"bar tall" + (b.users > b.seats ? " alert" : "")} style={{ marginTop: 8 }}><span style={{ width: `${Math.min(100, Math.round((b.users / Math.max(1, b.seats)) * 100))}%` }}></span></div></div>
              <div className="field"><label htmlFor="se">Seat limit</label>
                <div className="row" style={{ flexWrap: "nowrap" }}>
                  <input id="se" className="input num" inputMode="numeric" autoComplete="off" value={seat ?? String(b.seats)} aria-invalid={!!seE} aria-describedby={seE ? "seE" : undefined}
                    onChange={(e) => { setSeat(e.target.value.replace(/[^0-9]/g, "")); setSeE(""); }} />
                  <button type="button" className="btn ghost" onClick={saveSeats}>Save seats</button></div>
                {seE && <p className="ferr" id="seE" role="alert">{seE}</p>}</div>
            </div></section>
          </div>
          <section className="panel"><div className="panel-h"><h2 className="h2">Products</h2></div><div className="list">
            {PRODUCTS.map((k) => {
              const n = PRODUCT_INFO[k].name, asked = p.requests.find((r) => r.product === k);
              return (
                <div className="li" key={k}><span className="grow"><b>{n}</b><small>{PRODUCT_INFO[k].plain} · {PRODUCT_INFO[k].blurb}{asked ? ` · Requested ${asked.when}` : ""}</small></span>
                  {asked && !b.products[k] && <><button type="button" className="btn ghost sm" onClick={() => decide(asked, false)}>Decline</button>
                    <button type="button" className="btn lime sm" onClick={() => decide(asked, true)}>Approve</button></>}
                  <button type="button" className={"toggle" + (b.products[k] ? " on" : "")} role="switch" aria-checked={!!b.products[k]} aria-label={n} onClick={() => toggleProduct(k, n)}></button></div>
              );
            })}</div>
            {b.products.run && (<div className="pad stack">
              <span className="flabel">Agents: industry and result</span>
              <div className="field"><label htmlFor="ri1">Industry</label>
                <select id="ri1" className="select" value={ri.industry} onChange={(e) => setRi({ industry: e.target.value, result: "" })}>
                  <option value="">Choose one</option>{p.industries.map((x) => <option key={x.industry}>{x.industry}</option>)}</select></div>
              <div className="field"><label htmlFor="ri2">Result</label>
                <select id="ri2" className="select" value={ri.result} disabled={!ri.industry} onChange={(e) => setRi({ ...ri, result: e.target.value })}>
                  <option value="">Choose one</option>{(p.industries.find((x) => x.industry === ri.industry)?.results ?? []).map((r) => <option key={r}>{r}</option>)}</select></div>
              <button type="button" className="btn ghost" style={{ alignSelf: "flex-start" }} onClick={() => fire(A.setRunIntake({ tenantId: b.id, ...ri }))}>Save industry and result</button>
            </div>)}
          </section>
          <section className="panel"><div className="panel-h"><h2 className="h2">Branded app</h2></div><div className="pad stack">
            <div className="kv"><span>App name</span><b>{p.brand.appName ?? "Not branded (the owner sets it in Settings)"}</b></div>
            <div className="kv"><span>Logo</span>{/* eslint-disable-next-line @next/next/no-img-element -- a checked data: URL from our own server */}
              {p.brand.logo ? <img src={p.brand.logo} alt={`${p.brand.appName ?? b.name} logo`} style={{ maxHeight: 32, maxWidth: 160 }} /> : <b>None</b>}</div>
            <div className="kv"><span>Colours</span><b><span className="num">{p.brand.brandColour} · {p.brand.accentColour}</span></b></div>
            <div className="field"><label htmlFor="cd1">Own address</label>
              <div className="row"><input id="cd1" className="input" autoComplete="off" spellCheck={false} maxLength={253} placeholder="app.company.com" value={dom} onChange={(e) => setDom(e.target.value)} />
                <button type="button" className="btn ghost" onClick={() => fire(A.setCustomDomain({ tenantId: b.id, domain: dom }))}>Save address</button></div>
              <p className="tiny muted">Point the address’s DNS at the platform, add it as a custom hostname, then mark it live. Until then the company uses the shared address with its own look.</p></div>
            {p.brand.customDomain && <div className="kv"><span>{p.brand.customDomain}</span>
              <span className="row"><span className={"st " + (p.brand.domainStatus === "live" ? "ok" : "warn")}>{p.brand.domainStatus === "live" ? "Live" : "Waiting for DNS"}</span>
                <button type="button" className="btn ghost sm" onClick={() => domainLive(p.brand.domainStatus !== "live")}>{p.brand.domainStatus === "live" ? "Pause" : "Mark live"}</button></span></div>}
            <div className="field"><label htmlFor="pb1">“Powered by” line</label>
              <select id="pb1" className="select" value={p.brand.poweredBy} onChange={(e) => fire(A.setPoweredBy({ tenantId: b.id, value: e.target.value as "default" | "show" | "hide" }))}>
                <option value="default">Platform default (shown)</option><option value="show">Show</option><option value="hide">Hide</option></select></div>
          </div></section>
        </>)}

        {tab === "use" && (
          <div className="split">
            <section className="panel"><div className="panel-h"><h2 className="h2">Credits by action, {p.month}</h2></div><div className="pad stack">
              {p.usage.map((u) => <div className="hbar" key={u.label}><span>{u.label}</span><div className="bar" aria-hidden="true"><span style={{ width: `${u.w}%` }}></span></div><span className="num">{u.value}</span></div>)}
              {!p.usage.length && <div className="empty"><h3 className="h2">No credits used yet</h3><span className="small">Usage appears after their first search, call or test.</span></div>}
            </div></section>
            {p.sequencers.length > 0 && <Sequencers b={b.id} rows={p.sequencers} />}
            <section className="panel"><div className="panel-h"><h2 className="h2">Data comes from</h2><Link className="btn ghost sm" href={`/console/routing/${b.id}`}>Change routing</Link></div><div className="pad">
              {p.route.map((r) => <div className="kv" key={r.label}><span>{r.label}</span><b>{r.value}</b></div>)}</div></section>
          </div>
        )}

        {tab === "usr" && (<>
          <div className="row between">
            <input className="input" style={{ maxWidth: 280 }} type="search" aria-label="Search people" placeholder="Search people…" autoComplete="off" value={uq} onChange={(e) => setUq(e.target.value)} />
            <span className="row small muted">{people.length} shown of {p.people.length}
              {!b.deleting && <button type="button" className="btn ghost sm" onClick={() => setLoginOpen(true)}>Create login</button>}</span></div>
          {people.length ? (
            <div className="tbl-wrap" role="region" aria-label="People" tabIndex={0}><table className="tbl"><thead><tr><th>Person</th><th>Role</th><th>Last seen</th><th>MFA</th><th>Status</th></tr></thead><tbody>
              {people.map((r) => <tr key={r.id}><td className="nm">{r.name}</td><td>{r.role}</td><td className="muted">{r.seen}</td><td>{r.mfa}</td><td><span className={personCls(r.status)}>{r.status}</span></td></tr>)}
            </tbody></table></div>
          ) : p.people.length ? (
            <div className="panel empty"><h3 className="h2">Nobody matches</h3><span className="small">Try a shorter name.</span><button type="button" className="btn ghost sm" onClick={() => setUq("")}>Clear search</button></div>
          ) : (
            <div className="panel empty"><h3 className="h2">Nobody here yet</h3><span className="small">People appear once the owner accepts the invitation and invites their team. If the invite email can’t arrive, create their login here.</span>
              {!b.deleting && <button type="button" className="btn ghost sm" onClick={() => setLoginOpen(true)}>Create login</button>}</div>
          )}
          <div className="row small muted">
            <span>Owners assign roles. Only you can change who the owner is.</span>
            {eligible.length ? (<>
              <label className="sr-only" htmlFor="no">New owner</label>
              <select id="no" className="select" style={{ width: 200 }} value={newOwner} onChange={(e) => setNewOwner(e.target.value)}>
                <option value="">Choose the new owner…</option>{eligible.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select>
              <button type="button" className="linkbtn" onClick={changeOwner} disabled={!newOwner}>Change owner</button>
            </>) : <span>Someone has to accept their invitation before they can become the owner.</span>}
          </div>
        </>)}

        {tab === "act" && (p.activity.length ? (
          <div className="tbl-wrap" role="region" aria-label="Activity" tabIndex={0}><table className="tbl"><thead><tr><th>When</th><th>Who</th><th>What</th><th>Reason</th></tr></thead><tbody>
            {p.activity.map((r) => <tr key={r.id}><td className="num">{r.when}</td><td>{r.who}</td><td><Link href={`/console/audit/${r.id}`}>{r.what}</Link></td><td>{r.why}</td></tr>)}
          </tbody></table></div>
        ) : (
          <div className="panel empty"><h3 className="h2">No activity yet</h3><span className="small">Changes to this business are recorded here.</span><Link className="btn ghost sm" href="/console/audit">View audit log</Link></div>
        ))}

        {tab === "dan" && (
          <section className="panel"><div className="panel-h"><h2 className="h2">Access and removal</h2></div><div className="list">
            <div className="li"><span className="grow"><b>{b.suspended ? "Reactivate this business" : "Suspend this business"}</b><small>{b.suspended ? "People can sign in again" : "Nobody can sign in until you reactivate it"}</small></span>
              <button type="button" className={"btn" + (b.suspended ? " ghost" : " danger")} onClick={suspend}>{b.suspended ? "Reactivate business" : "Suspend business"}</button></div>
            <div className="li"><span className="grow"><b>Look inside with consent</b><small>{b.owner} has to agree first</small></span>
              <Link className="btn ghost" href={`/console/oversight/access?business=${b.id}`}>Ask for access</Link></div>
            <div className="li"><span className="grow"><b>Delete this business</b><small>Everything is kept for 30 days, then removed for good</small></span>
              <button type="button" className="btn danger" onClick={del}>Delete business</button></div>
          </div></section>
        )}
      </div>

      {loginOpen && <CreateLoginDialog title="Create a login" eyebrow={`${b.name} · ${b.users} of ${b.seats} seats used`} run={run}
        submit={(i) => A.createBusinessLogin({ tenantId: b.id, name: i.name, login: i.login, role: i.role ?? "sales", password: i.password, reason: i.reason })}
        onClose={() => setLoginOpen(false)} />}
      {crOpen && <CreditsDialog b={b} onClose={() => setCrOpen(false)} ask={ask} run={run} />}
      {dialog}
    </>
  );
}

type Kind = "add" | "promo" | "fix" | "refund";
function CreditsDialog({ b, onClose, ask, run }: {
  b: DetailProps["b"]; onClose: () => void;
  ask: ReturnType<typeof useConfirm>["ask"]; run: ReturnType<typeof useRun>["run"];
}) {
  const [kind, setKind] = useState<Kind>("add");
  const [n, setN] = useState("");
  const [why, setWhy] = useState("");
  const [e1, setE1] = useState("");
  const [e2, setE2] = useState("");
  const [code, setCode] = useState("");
  const [e3, setE3] = useState("");
  const first = useRef<HTMLSelectElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const opener = useRef<Element | null>(null);
  useEffect(() => {
    opener.current = document.activeElement;
    first.current?.focus();
    return () => { (opener.current as HTMLElement | null)?.focus?.(); };
  }, []);
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") { e.stopPropagation(); onClose(); return; }
    if (e.key !== "Tab" || !box.current) return;
    const f = box.current.querySelectorAll<HTMLElement>("select,input,button");
    const a = f[0], z = f[f.length - 1];
    if (e.shiftKey && document.activeElement === a) { e.preventDefault(); z.focus(); }
    else if (!e.shiftKey && document.activeElement === z) { e.preventDefault(); a.focus(); }
  };
  const neg = kind === "fix" || kind === "refund";
  const amount = parseInt(n, 10) || 0;
  const label = { add: "Credits added", promo: "Promotional credits added", fix: "Credits corrected", refund: "Credits refunded" }[kind];
  const submit = async () => {
    const a = !amount ? "Enter how many credits, like 5000." : neg && amount > b.balance ? `They have ${num(b.balance)} credits. Enter that or less.` : "";
    const c = why.trim() ? "" : "Add a reason for the audit log.";
    const d = /^\d{6}$/.test(code) ? "" : "Enter the 6-digit code your authenticator app shows now.";
    setE1(a); setE2(c); setE3(d);
    if (a || c || d) return;
    const go = () => run(A.adjustCredits({ tenantId: b.id, kind, amount, reason: why.trim(), typed: b.name, code }), {
      undo: (r) => {
        const u = undoCredit(r.data);
        return "cancelRequest" in u ? A.decideCreditRequest({ id: u.cancelRequest, decision: "cancel" }) : A.reverseCredits({ tenantId: b.id, entryId: u.reverseEntry });
      },
    });
    if (neg || amount > 10000) {
      onClose();
      ask({ title: `${label}: ${num(amount)} for ${b.name}?`, description: `The wallet goes from ${num(b.balance)} to ${num(b.balance + (neg ? -amount : amount))} credits.`,
        verb: neg ? "Remove credits" : "Add credits", danger: neg, typeToConfirm: b.name }, () => go());
      return;
    }
    const err = await go();
    if (err) setE1(err); else onClose();
  };
  return (
    <div className="scrim" onKeyDown={onKey}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="cr-h" ref={box}>
        <div className="modal-h"><div className="stack s4"><span className="eyebrow">{b.name} · {num(b.balance)} credits now</span><h3 className="h1" id="cr-h">Adjust credits</h3></div></div>
        <div className="modal-b">
          <div className="field"><label htmlFor="ct">What is it?</label>
            <select id="ct" ref={first} className="select" value={kind} onChange={(e) => { setKind(e.target.value as Kind); setE1(""); }}>
              <option value="add">Add paid credits</option><option value="promo">Add promotional credits</option><option value="fix">Remove credits (correction)</option><option value="refund">Refund credits</option></select></div>
          <div className="field"><label htmlFor="cn">Credits</label>
            <input id="cn" className="input num" inputMode="numeric" autoComplete="off" placeholder="5,000…" value={n} aria-invalid={!!e1} aria-describedby={e1 ? "e1" : undefined}
              onChange={(e) => { setN(e.target.value.replace(/[^0-9]/g, "")); setE1(""); }} />
            {e1 && <p className="ferr" id="e1" role="alert">{e1}</p>}</div>
          <div className="field"><label htmlFor="cw">Reason for the audit log</label>
            <input id="cw" className="input" autoComplete="off" value={why} maxLength={500} aria-invalid={!!e2} aria-describedby={e2 ? "e2" : undefined}
              onChange={(e) => { setWhy(e.target.value); setE2(""); }} />
            {e2 && <p className="ferr" id="e2" role="alert">{e2}</p>}</div>
          <div className="field"><label htmlFor="cc">Code from your authenticator app</label>
            <input id="cc" className="input num" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} aria-invalid={!!e3} aria-describedby={`cc-h${e3 ? " e3" : ""}`}
              onChange={(e) => { setCode(e.target.value.replace(/[^0-9]/g, "")); setE3(""); }} />
            <small className="muted" id="cc-h">Credits are money, so every change needs your code. Large amounts, and a second credit to the same business within a day, wait for another platform staff member on Wallet &amp; promos.</small>
            {e3 && <p className="ferr" id="e3" role="alert">{e3}</p>}</div>
        </div>
        <div className="modal-f"><button type="button" className="btn ghost" onClick={onClose}>Cancel</button><button type="button" className="btn lime" onClick={submit}>{neg ? "Remove credits" : "Add credits"}</button></div>
      </div>
    </div>
  );
}

/** The platform's email sequence account, lent to this business when it hasn't connected its own. */
function Sequencers({ b, rows }: { b: string; rows: DetailProps["sequencers"] }) {
  const { run, pending } = useRun();
  const [client, setClient] = useState<Record<string, string>>(Object.fromEntries(rows.map((r) => [r.providerKey, r.clientId ?? ""])));
  const [err, setErr] = useState<{ key: string; msg: string } | null>(null);
  const own = (s: string) => (s === "active" ? "Own account connected" : s === "needs_reconnect" ? "Own account needs reconnecting" : "No own account");
  return (
    <section className="panel"><div className="panel-h"><h2 className="h2">Email sequences</h2></div>
      <div className="pad stack" style={{ gap: 20 }}>{rows.map((r) => (
        <div className="stack" key={r.providerKey} style={{ gap: 12 }}>
          <div className="row between" style={{ gap: 12, alignItems: "flex-start" }}>
            <span className="stack s4"><b>{r.providerName}</b><span className="small muted">{own(r.own)}{r.lent ? ` · platform account lent${r.clientId ? ` (client ${r.clientId})` : ""}` : ""}{r.own === "active" && r.lent ? " · their own account is used first" : ""}</span></span>
            <button type="button" className={"toggle" + (r.lent ? " on" : "")} role="switch" aria-checked={r.lent} aria-label={`Lend the platform’s ${r.providerName} account`} disabled={pending}
              onClick={() => { setErr(null); run(A.setPlatformSequences({ tenantId: b, providerKey: r.providerKey, on: !r.lent, clientId: client[r.providerKey] }), { onFail: (x) => setErr({ key: r.providerKey, msg: x.error }) }); }} />
          </div>
          <div className="field">
            <label htmlFor={`cl-${r.providerKey}`}>Client id (optional)</label>
            <input id={`cl-${r.providerKey}`} className="input" autoComplete="off" spellCheck={false} maxLength={100} value={client[r.providerKey] ?? ""} disabled={r.lent}
              onChange={(e) => setClient({ ...client, [r.providerKey]: e.target.value })} aria-invalid={err?.key === r.providerKey}
              aria-describedby={`cl-${r.providerKey}-h${err?.key === r.providerKey ? ` cl-${r.providerKey}-e` : ""}`} />
            {err?.key === r.providerKey && <p className="ferr" id={`cl-${r.providerKey}-e`} role="alert">{err.msg}</p>}
            <span className="small muted" id={`cl-${r.providerKey}-h`}>Limits the business to one client in the platform account. Set it before switching on; switch off to change it.</span>
          </div>
        </div>
      ))}</div>
    </section>
  );
}
