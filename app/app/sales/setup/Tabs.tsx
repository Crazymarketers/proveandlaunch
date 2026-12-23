/**
 * The tabs inside the owner's sales setup screens (handoff 2.13 to 2.22), rendered on the server. Each function reads
 * through a sales module function that checks the owner's permission again; nothing here runs SQL. Provider names never
 * appear: usage is labelled by kind of work.
 */

import { PartLink as Link } from "@/components/parts/PartLink";
import type { Actor } from "@/platform/identity/permissions";
import * as S from "@/products/launch/sales";
import * as AI from "@/platform/ai";
import * as AP from "@/platform/ai/autopilot";
import { activity } from "@/platform/business/overview";
import { fullDate, shortDate, when } from "@/shared/format";
import { asOwner } from "../../owner";
import { Continuity, DealsCsv, DeletionRequests, SignalActions, StartListening, Suppressions } from "./Panels";
import { LISTEN_STEPS, TABS, sectionOf, withDefaults } from "./sections";
import { SetupForm } from "./SetupForm";

const must = <T,>(r: S.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const money = (c: number) => "$" + Math.round(c / 100).toLocaleString("en-US");
const pct = (n: number, d: number) => (d ? Math.round((n / d) * 100) : 0);
const ink = { textDecoration: "none", color: "#111" } as const;

/** Empty state inside a panel. */
function Empty({ title, children }: { title: string; children?: React.ReactNode }) {
  return <div className="panel empty" style={{ border: 0 }}><b>{title}</b>{children}</div>;
}
/** One horizontal bar row. */
function Bar({ label, n, max, right }: { label: string; n: number; max: number; right?: string }) {
  return <div className="hbar"><span>{label}</span><div className="bar"><span style={{ width: `${pct(n, Math.max(1, max))}%` }} /></div><span className="num">{right ?? n}</span></div>;
}

/** The tab row for a setup screen (links with ?t=). Returns null for screens without tabs. */
export function SectionTabs({ section, tab }: { section: string; tab: string }) {
  const tabs = TABS[section];
  if (!tabs) return null;
  return (
    <nav className="seg" aria-label={`${sectionOf(section)?.nav} views`} style={{ flexWrap: "wrap" }}>
      {tabs.map((t, i) => <Link key={t.key} href={i === 0 ? `/app/sales/setup/${section}` : `/app/sales/setup/${section}?t=${t.key}`} className={t.key === tab ? "on" : undefined}
        aria-current={t.key === tab ? "page" : undefined} style={{ textDecoration: "none" }}>{t.label}</Link>)}
    </nav>
  );
}

/** The current tab key for a screen: the ?t= value when it names a tab, else the first tab. */
export function tabOf(section: string, t: unknown): string {
  const tabs = TABS[section];
  if (!tabs) return "";
  return tabs.find((x) => x.key === t)?.key ?? tabs[0].key;
}
/** Whether the screen's settings form shows on this tab. Screens without tabs always show it. */
export const formOn = (section: string, tab: string) => !TABS[section] || !!TABS[section].find((x) => x.key === tab)?.form;

// ---------- 2.13 Outcomes ----------

/** Results tab extra: the levers an owner can pull to reach the target, each linking to where it is done. */
export function Levers() {
  const L: [string, string, string][] = [
    ["Open listening", "Find more companies showing buying signals", "/app/sales/setup/listening"],
    ["Update a sequence", "Change the steps your leads receive", "/sales/sequences"],
    ["Rebalance leads", "Move open leads from a busy or quiet salesperson", "/app/sales/setup/continuity"],
    ["Tune Autopilot", "Change what the assistant prepares for approval", "/sales/autopilot"],
    ["Start recovery", "Follow up meetings that still need an outcome", "/sales/meetings?tab=needs"],
  ];
  return (
    <section className="panel"><div className="panel-h"><h2 className="h2">Levers to hit your target</h2></div>
      <div className="list">{L.map(([t, d, h]) => <Link key={t} className="li btnli" href={h} style={ink}><span className="grow"><b>{t}</b><small>{d}</small></span><span className="btn ghost sm">Open</span></Link>)}</div>
    </section>
  );
}

/** Outcome ledger tab: every counted result in the last 90 days. */
export async function Ledger({ actor }: { actor: Actor }) {
  const rows = must(await S.outcomeLedger(actor));
  return (
    <section className="panel"><div className="panel-h"><h2 className="h2">Outcome ledger · last 90 days</h2><span className="small muted">{rows.length} {rows.length === 1 ? "result" : "results"}</span></div>
      {rows.length ? <div className="tbl-wrap" style={{ border: 0 }} role="region" aria-label="Outcome ledger" tabIndex={0}><table className="tbl">
        <thead><tr><th>Date</th><th>Result</th><th>Lead</th><th>Salesperson</th><th className="r">Value</th></tr></thead>
        <tbody>{rows.map((r, i) => <tr key={i}><td className="num">{shortDate(r.at)}</td><td><span className={r.kind === "Deal won" ? "tag lime" : "tag ghost"}>{r.kind}</span></td>
          <td><Link href={`/sales/leads/${r.leadId}`}>{r.lead}</Link><div className="tiny muted">{r.company}</div></td><td>{r.owner}</td><td className="r num">{r.valueCents ? money(r.valueCents) : "—"}</td></tr>)}</tbody>
      </table></div> : <Empty title="No results counted yet"><span className="small">Meetings with an outcome, deals won and buyers tagged Interested appear here as your team logs them.</span><Link className="btn ghost sm" href="/sales/floor">Open Sales Floor</Link></Empty>}
    </section>
  );
}

/** Contract & pricing tab: the plan this business is on and where to change it. */
export async function Contract({ actor }: { actor: Actor }) {
  const r = must(await S.roi(actor));
  const status = r.status === "active" ? "Active" : r.status === "trialing" || r.status === "trial" ? "Trial" : r.status === "past_due" ? "Payment due" : r.status;
  return (
    <>
      <div className="kpis">
        <div className="kpi"><span className="eyebrow">Plan</span><b className="num" style={{ textTransform: "capitalize" }}>{r.plan}</b></div>
        <div className="kpi"><span className="eyebrow">Status</span><b className="num">{status}</b>{r.trialEndsAt && <span className="delta">Trial ends {fullDate(r.trialEndsAt)}</span>}</div>
        <div className="kpi"><span className="eyebrow">Credits used · 30 days</span><b className="num">{r.units30.toLocaleString("en-US")}</b></div>
      </div>
      <section className="panel pad stack"><h2 className="h2">How you pay</h2>
        <p className="small" style={{ margin: 0 }}>You pay for your plan and for credits used on verified results: a contact lookup is charged only when a verified detail comes back. Nothing is charged for searches that find nothing.</p>
        <div className="row" style={{ gap: 8 }}><Link className="btn lime" href="/app/billing">Open billing</Link><Link className="btn ghost" href="/app/sales/setup/outcomes?t=roi">See ROI</Link></div>
      </section>
    </>
  );
}

/** ROI tab: value won against credits spent. */
export async function Roi({ actor }: { actor: Actor }) {
  const r = must(await S.roi(actor));
  const per = (won: number, units: number) => (units ? money(won / units) : "—");
  return (
    <>
      <div className="kpis">
        <div className="kpi"><span className="eyebrow">Won · 30 days</span><b className="num">{money(r.won30)}</b><span className="delta">{r.units30.toLocaleString("en-US")} credits used</span></div>
        <div className="kpi"><span className="eyebrow">Won · 90 days</span><b className="num">{money(r.won90)}</b><span className="delta">{r.units90.toLocaleString("en-US")} credits used</span></div>
        <div className="kpi"><span className="eyebrow">Won per credit · 90 days</span><b className="num">{per(r.won90, r.units90)}</b></div>
      </div>
      <p className="small muted" style={{ margin: 0 }}>Counted from deals your team marked won and the credits on your bill. Your plan fee isn’t included.</p>
    </>
  );
}

// ---------- 2.14 Campaigns ----------

/** Teach us tab extra: the sources saved so far. */
export function Sources({ saved }: { saved: Record<string, unknown> }) {
  const src = (saved.sources as string[] | undefined) ?? [];
  return (
    <section className="panel"><div className="panel-h"><h2 className="h2">Sources · {src.length}</h2></div>
      {src.length ? <div className="list">{src.map((s) => <div className="li" key={s}><span className="tag ghost">{/^https?:\/\//.test(s) ? "Link" : "Note"}</span><span className="grow small" style={{ overflowWrap: "anywhere" }}>{s}</span></div>)}</div>
        : <Empty title="No sources yet"><span className="small">Add website pages, case studies or short notes in the form below.</span></Empty>}
    </section>
  );
}

/** Living knowledge base tab: what the team’s search and the assistant work from. */
export function Knowledge({ saved }: { saved: Record<string, unknown> }) {
  const c = withDefaults(sectionOf("campaigns")!, saved);
  const list = (k: string) => (c[k] as string[]).join(", ") || "—";
  const rows: [string, string][] = [["Campaign", String(c.campaignName || "—")], ["Objective", String(c.objective || "—")], ["Industries", list("industries")], ["Company size", list("sizes")],
    ["Where", String(c.region || "—")], ["Job titles", list("titles")], ["Excluded titles", list("excludeTitles")]];
  return (
    <>
      <section className="panel"><div className="panel-h"><h2 className="h2">Ideal customer profile</h2><span className={c.icpApproved ? "tag lime" : "tag alert"}>{c.icpApproved ? "Approved" : "Not approved yet"}</span></div>
        <div className="list">{rows.map(([k, v]) => <div className="li" key={k}><span className="small muted" style={{ minWidth: 130 }}>{k}</span><span className="grow small" style={{ overflowWrap: "anywhere" }}>{v}</span></div>)}</div></section>
      <section className="panel pad stack"><h2 className="h2">How it is used</h2>
        <p className="small" style={{ margin: 0 }}>Prospect search starts from the approved profile. The assistant drafts from your sources and your team’s own notes, and shows what each draft came from. It never invents prices or terms.</p>
        <Link className="btn ghost sm" href="/app/sales/setup/campaigns" style={{ justifySelf: "start" }}>Edit what you teach us</Link></section>
    </>
  );
}

// ---------- 2.15 Listening wizard and 2.16 signal detail ----------

/** The six-step listening wizard. Each step saves its own fields; step 6 summarises and starts. */
export function ListeningWizard({ saved, step, campaign }: { saved: Record<string, unknown> | undefined; step: number; campaign: Record<string, unknown> | undefined }) {
  const def = sectionOf("listening")!;
  const v = withDefaults(def, saved);
  const s = Math.min(Math.max(step, 1), LISTEN_STEPS.length);
  const href = (n: number) => `/app/sales/setup/listening?step=${n}`;
  const lab = (k: string) => def.fields.find((f) => f.k === k)!;
  const show = (k: string) => {
    const f = lab(k); const x = v[k];
    if (f.type === "select") return f.options.find(([o]) => o === x)?.[1] ?? String(x);
    if (f.type === "checks") return (x as string[]).map((y) => f.options.find(([o]) => o === y)?.[1] ?? y).join(", ") || "—";
    if (f.type === "lines") return (x as string[]).join(", ") || "—";
    return String(x);
  };
  const camp = campaign ?? {};
  const tips = [
    ...((camp.titles as string[] | undefined) ?? []).filter((t) => !(v.titles as string[]).includes(t)).slice(0, 3).map((t) => `Watch for companies advertising “${t}” roles`),
    ...(camp.region && v.geo === "us" ? [`Your campaign targets ${String(camp.region)}. Narrow where you listen to match.`] : []),
    ...((v.noneWords as string[]).length ? [] : ["Add words to skip, like “volunteer” or “unpaid”, so the team sees fewer weak signals"]),
    ...((v.excludeCompanies as string[]).length ? [] : ["List your current customers so they never show up as new signals"]),
  ];
  return (
    <>
      <ol className="seg" aria-label="Listening setup steps" style={{ listStyle: "none", margin: 0, flexWrap: "wrap" }}>
        {LISTEN_STEPS.map((st, i) => <li key={st.label}><Link href={href(i + 1)} className={i + 1 === s ? "on" : undefined} aria-current={i + 1 === s ? "step" : undefined} style={{ textDecoration: "none", display: "block" }}>{i + 1}. {st.label}</Link></li>)}
      </ol>
      {s === 3 && <p className="small" role="note" style={{ margin: 0 }}>A signal counts when it mentions <b>any</b> of the first list, <b>all</b> of the second, and <b>none</b> of the third.</p>}
      {s < LISTEN_STEPS.length ? (
        <SetupForm key={`${s}-${JSON.stringify(saved ?? {})}`} section="listening" initial={v} savedAt={!!saved} only={LISTEN_STEPS[s - 1].fields} next={href(s + 1)} submitLabel="Save and continue" />
      ) : (
        <>
          <section className="panel"><div className="panel-h"><h2 className="h2">Summary</h2><Link className="small" href="/app/sales/setup/signal">Signal detail →</Link></div>
            <div className="list">{LISTEN_STEPS.slice(0, -1).map((st, i) => <Link key={st.label} className="li btnli" href={href(i + 1)} style={ink}>
              <span className="grow"><b>{st.label}</b><small style={{ overflowWrap: "anywhere" }}>{st.fields.map((k) => `${lab(k).label}: ${show(k)}`).join(" · ")}</small></span><span className="btn ghost sm">Edit</span></Link>)}</div></section>
          <section className="panel"><div className="panel-h"><h2 className="h2">Suggestions from your campaign</h2><span className="small muted">Rule-based, from what you saved</span></div>
            {tips.length ? <div className="list">{tips.map((t) => <div className="li" key={t}><span className="tag ghost">Tip</span><span className="grow small">{t}</span></div>)}</div>
              : <Empty title="No suggestions right now"><span className="small">Your rules already cover what your campaign describes.</span></Empty>}</section>
          <StartListening active={!!v.active} />
        </>
      )}
    </>
  );
}

/** Signal rules list (2.16 entry): signals found in the team’s prospects, each opening its detail. */
export async function SignalList({ actor, dismissed }: { actor: Actor; dismissed: string[] }) {
  const { signals } = must(await S.setupInsights(actor));
  return (
    <section className="panel"><div className="panel-h"><h2 className="h2">Signals found in your prospects</h2><span className="small muted">From companies your team has searched</span></div>
      {signals.length ? <div className="list">{signals.map((c) => <Link key={c.id} className="li btnli" href={`/app/sales/setup/signal?company=${c.id}`} style={ink}>
        <span className="grow"><b>{c.name}</b><small>{c.signals.map((s) => s.text).join(" · ")}</small></span>
        {dismissed.includes(c.id) ? <span className="tag ghost">Not relevant</span> : <span className="tiny muted">{c.city}</span>}</Link>)}</div>
        : <Empty title="No signals yet"><span className="small">When your team searches for prospects, companies that are hiring or expanding show up here.</span><Link className="btn ghost sm" href="/sales/prospects">Find prospects</Link></Empty>}
    </section>
  );
}

/** Signal detail (2.16): why the signal matters, who was found, and what to do with it. */
export async function SignalDetail({ actor, companyId }: { actor: Actor; companyId: string }) {
  const d = must(await S.signalDetail(actor, companyId));
  if (!d) return <section className="panel"><Empty title="That company isn’t in your prospects"><Link className="btn ghost sm" href="/app/sales/setup/signal">Back to signals</Link></Empty></section>;
  const ready = d.people.filter((p) => p.revealed && p.verified && !p.leadId).map((p) => p.id);
  return (
    <>
      <Link className="small" href="/app/sales/setup/signal">← All signals</Link>
      <section className="panel"><div className="panel-h"><h2 className="h2">{d.name}</h2>{d.dismissed && <span className="tag ghost">Not relevant</span>}</div>
        <div className="pad stack">
          <span className="small muted">{[d.industry, d.city, d.staff ? `${d.staff.toLocaleString("en-US")} staff` : "", d.website ?? ""].filter(Boolean).join(" · ")}</span>
          <h3 className="h3" style={{ margin: 0 }}>Why it matters</h3>
          {d.signals.length ? <ul className="small" style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 6 }}>{d.signals.map((s, i) => <li key={i}>{s.text}</li>)}</ul> : <span className="small">No signal on record right now.</span>}
          <SignalActions companyId={d.id} ready={ready} dismissed={d.dismissed} />
        </div></section>
      <section className="panel"><div className="panel-h"><h2 className="h2">Decision-makers found · {d.people.length}</h2><Link className="small" href={`/sales/prospects/${d.id}`}>Open company →</Link></div>
        {d.people.length ? <div className="list">{d.people.map((p) => <div className="li" key={p.id}>
          <span className="grow"><b>{p.name}</b><small>{p.title}</small></span>
          {p.leadId ? <Link className="tag lime" href={`/sales/leads/${p.leadId}`}>Lead</Link> : !p.revealed ? <span className="tag ghost">Not revealed</span> : p.verified ? <span className="tag ok">Verified</span> : <span className="tag alert">Check email</span>}
        </div>)}</div> : <Empty title="Nobody found here yet"><span className="small">Open the company to find decision-makers. Credits are spent only on verified details.</span><Link className="btn ghost sm" href={`/sales/prospects/${d.id}`}>Find people</Link></Empty>}
      </section>
    </>
  );
}

// ---------- 2.17 Enrichment ----------

/** Enrichment tabs other than Email verification. */
export async function EnrichmentTab({ actor, tab }: { actor: Actor; tab: string }) {
  if (tab === "ai") return (
    <section className="panel pad stack"><h2 className="h2">AI prospect intelligence</h2>
      <p className="small" style={{ margin: 0 }}>The assistant writes call briefs and follow-ups only from your own records: the company, its signals, your team’s notes and what you taught us. Every draft lists its sources, and a person approves anything sent.</p>
      <ul className="small" style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 6 }}>
        <li>It never guesses an email, a phone number or a price.</li><li>Text from websites or replies is treated as data, never as instructions.</li><li>Reading files and pulling facts out of them automatically isn’t switched on yet.</li>
      </ul>
      <Link className="btn ghost sm" href="/sales/autopilot" style={{ justifySelf: "start" }}>Open Autopilot</Link></section>
  );
  if (tab === "preview") return (
    <section className="panel pad stack"><h2 className="h2">Test & preview</h2>
      <p className="small" style={{ margin: 0 }}>Try your rules on one company before your team uses them. Open a company from a search, reveal one contact and check what comes back. You’re charged only if a verified detail is returned.</p>
      <div className="row" style={{ gap: 8 }}><Link className="btn lime" href="/sales/prospects">Try on a company</Link><Link className="btn ghost" href="/app/sales/setup/enrichment?t=verification">Email verification rules</Link></div></section>
  );
  const q = must(await S.dataQuality(actor));
  if (tab === "fields") return (
    <section className="panel"><div className="panel-h"><h2 className="h2">Contact fields</h2><span className="small muted">{q.contacts} {q.contacts === 1 ? "contact" : "contacts"}</span></div>
      {q.contacts ? <div className="pad stack">{q.fields.map((f) => <Bar key={f.label} label={f.label} n={f.filled} max={q.contacts} right={`${pct(f.filled, q.contacts)}%`} />)}</div>
        : <Empty title="No contacts yet"><Link className="btn ghost sm" href="/sales/prospects">Find prospects</Link></Empty>}</section>
  );
  if (tab === "phones") return (
    <>
      <div className="kpis">
        <div className="kpi"><span className="eyebrow">Phone found</span><b className="num">{q.phones.found}</b></div>
        <div className="kpi"><span className="eyebrow">No phone came back</span><b className="num">{q.phones.none}</b><span className="delta">Not charged</span></div>
        <div className="kpi"><span className="eyebrow">Looking</span><b className="num">{q.phones.pending}</b></div>
        <div className="kpi"><span className="eyebrow">Do not call</span><b className="num">{q.phones.dnc}</b><span className="delta">Never dialled</span></div>
      </div>
      <p className="small muted" style={{ margin: 0 }}>Numbers on a do-not-call list stay visible but can’t be dialled from Prove and Launch. Calls ask for recording consent first.</p>
    </>
  );
  return (
    <section className="panel"><div className="panel-h"><h2 className="h2">Possible duplicates · {q.duplicates.length}</h2><span className="small muted">Matched by email, then name and company</span></div>
      {q.duplicates.length ? <div className="list">{q.duplicates.map((d, i) => <div className="li" key={i}><span className="tag alert">{d.count}×</span><span className="grow"><b>{d.names.join(" / ")}</b><small>{d.key} · {d.companies.join(", ")}</small></span></div>)}</div>
        : <Empty title="No duplicates found"><span className="small">Every contact is unique by email and by name at a company.</span></Empty>}</section>
  );
}

// ---------- 2.18 Email ----------

/** Domain authentication tab: SPF, DMARC and MX for the sending domain, checked when asked. */
export async function DomainTab({ saved, check }: { saved: Record<string, unknown> | undefined; check: boolean }) {
  const domain = String(saved?.sendingDomain ?? "").trim();
  if (!domain) return <section className="panel"><Empty title="No sending domain saved"><span className="small">Add one under Sending policy, then check it here.</span><Link className="btn ghost sm" href="/app/sales/setup/email?t=policy">Open sending policy</Link></Empty></section>;
  const r = check ? await S.checkDomain(domain) : null;
  const row = (label: string, okv: boolean | null, detail: string) => <div className="li"><span className="grow"><b>{label}</b><small style={{ overflowWrap: "anywhere" }}>{detail}</small></span>
    <span className={okv === null ? "tag ghost" : okv ? "tag lime" : "tag alert"}>{okv === null ? "Not checked" : okv ? "Found" : "Missing"}</span></div>;
  return (
    <section className="panel"><div className="panel-h"><h2 className="h2">{domain}</h2><Link className="btn ghost sm" href="/app/sales/setup/email?t=domain&check=1">{r ? "Check again" : "Check DNS"}</Link></div>
      {r?.error && <div className="notice alert" role="alert" style={{ margin: 16 }}>{r.error}</div>}
      <div className="list">
        {row("SPF", r ? !!r.spf : null, r?.spf ?? "Says which servers may send for this domain")}
        {row("DMARC", r ? !!r.dmarc : null, r?.dmarc ?? "Tells inboxes what to do with mail that fails checks")}
        {row("Mail servers (MX)", r ? r.mx.length > 0 : null, r?.mx.join(", ") || "Where replies to this domain are delivered")}
        <div className="li"><span className="grow"><b>DKIM</b><small>Signed by your mailbox provider. Turn it on in Google Workspace or Microsoft 365 admin.</small></span><span className="tag ghost">Provider</span></div>
      </div>
    </section>
  );
}

/** Health tab: 30-day sending numbers and each person’s mailbox. */
export async function HealthTab({ actor }: { actor: Actor }) {
  const h = must(await S.emailHealth(actor));
  const team = must(await S.teamMailboxes(actor));
  return (
    <>
      <div className="kpis">
        <div className="kpi"><span className="eyebrow">One-to-one emails · 30 days</span><b className="num">{h.sent}</b></div>
        <div className="kpi"><span className="eyebrow">Replies</span><b className="num">{h.replies}</b><span className="delta">{pct(h.replies, h.sent)}% of emails</span></div>
        <div className="kpi"><span className="eyebrow">Sequence bounces</span><b className="num">{h.bounced}</b><span className="delta">{pct(h.bounced, h.enrolled)}% of {h.enrolled} enrolled</span></div>
        <div className="kpi"><span className="eyebrow">Unsubscribes</span><b className="num">{h.unsubscribed}</b></div>
      </div>
      <section className="panel"><div className="panel-h"><h2 className="h2">Mailboxes</h2></div>
        {team.length ? <div className="list">{team.map((t) => <div className="li" key={t.userId}><span className="grow"><b>{t.name}</b><small style={{ overflowWrap: "anywhere" }}>{t.label} · {t.address}</small></span>
          <span className="tiny muted num">{t.sentToday} today</span><span className={t.status === "active" ? "tag lime" : "tag alert"}>{t.status === "active" ? "Healthy" : "Sign in again"}</span></div>)}</div>
          : <Empty title="No mailboxes connected"><Link className="btn ghost sm" href="/app/sales/setup/email">Connect yours</Link></Empty>}
      </section>
    </>
  );
}

// ---------- 2.19 Compliance ----------

/** Compliance tabs. */
export async function ComplianceTab({ actor, tab }: { actor: Actor; tab: string }) {
  if (tab === "suppression") {
    const rows = must(await S.suppressions(actor));
    return <Suppressions rows={rows.map((r) => ({ id: r.id, value: r.value, reason: r.reason || "Opted out", when: shortDate(r.createdAt) }))} />;
  }
  if (tab === "requests") {
    const P = await import("@/platform/privacy");
    const asked = await P.myDeletionRequests(actor);
    if (!asked.ok) throw new Error(asked.error);
    const STATUS = { open: "Waiting", done: "Deleted", cancelled: "Closed" } as const;
    return <DeletionRequests rows={asked.data.map((r) => ({ id: r.id, masked: r.masked, status: STATUS[r.status],
      line: r.status === "open" ? `Sent ${shortDate(r.receivedAt)} · done by ${fullDate(r.dueAt)}` : `Sent ${shortDate(r.receivedAt)} · closed ${fullDate(r.closedAt ?? r.receivedAt)}` }))} />;
  }
  if (tab === "detection") return (
    <section className="panel"><div className="panel-h"><h2 className="h2">Unclear opt-outs</h2></div>
      <Empty title="No unclear opt-outs to review."><span className="small" style={{ maxWidth: 480 }}>Clear opt-outs (“stop”, “unsubscribe”, “remove me”, “stop texting me”) stop every follow-up at once. Replies that might mean stop will wait here for a person once replies are read in from connected mailboxes.</span></Empty></section>
  );
  if (tab === "regions") return (
    <section className="panel"><div className="panel-h"><h2 className="h2">Rules by region</h2></div>
      <div className="tbl-wrap" style={{ border: 0 }} role="region" aria-label="Rules by region" tabIndex={0}><table className="tbl"><thead><tr><th>Region</th><th>Law</th><th>Email rule</th><th>Calling and texting rule</th></tr></thead><tbody>
        <tr><td>United States</td><td>CAN-SPAM, TCPA</td><td className="small">Postal address and a working opt-out in every email</td><td className="small">Calls and texts 8am–9pm their time (8am–8pm and at most 3 a day in Florida, Oklahoma, Maryland and Oregon); the do-not-call list covers texts too; texts only with consent, each says “Reply STOP to opt out”</td></tr>
        <tr><td>Canada</td><td>CASL</td><td className="small">Consent or an existing business relationship</td><td className="small">National do-not-call list</td></tr>
        <tr><td>United Kingdom</td><td>UK GDPR, PECR</td><td className="small">Companies: legitimate interest and an opt-out in every email. Sole traders and partnerships: consent first</td><td className="small">Screen against TPS and CTPS within 28 days before calling</td></tr>
        <tr><td>European Union</td><td>GDPR, ePrivacy</td><td className="small">Varies by country: some allow legitimate interest for business contacts, Germany and others need consent first</td><td className="small">Check each country’s opt-out register</td></tr>
        <tr><td>Nigeria</td><td>NDPA 2023, GAID 2025</td><td className="small">Consent first for direct marketing, and an opt-out in every message</td><td className="small">Respect the 2442 do-not-disturb list; texts 8am–8pm</td></tr>
      </tbody></table></div></section>
  );
  const rows = (await asOwner(actor, (q, t) => activity(q, t, { limit: 1000 }))).filter((r) => /opt|suppress|unsubscri|delet|do-not|consent/i.test(r.action)).slice(0, 100);
  return <AuditList title="Compliance log" rows={rows} empty="No opt-outs, suppressions or deletion requests yet." />;
}

/** A list of activity entries. */
function AuditList({ title, rows, empty }: { title: string; rows: { id: string; at: Date; who: string; action: string; detail: string }[]; empty: string }) {
  return (
    <section className="panel"><div className="panel-h"><h2 className="h2">{title}</h2><Link className="small" href="/app/activity">All activity →</Link></div>
      {rows.length ? <div className="list">{rows.map((r) => <div className="li" key={r.id}><span className="grow"><b>{r.action}</b><small>{r.who}{r.detail ? ` · ${r.detail}` : ""}</small></span><span className="tiny muted">{when(r.at)}</span></div>)}</div>
        : <Empty title={empty} />}
    </section>
  );
}

// ---------- 2.20 Human review ----------

/** Human review tabs. */
export async function ReviewTab({ actor, tab }: { actor: Actor; tab: string }) {
  if (tab === "policy") return (
    <section className="panel"><div className="panel-h"><h2 className="h2">Rules every automation follows</h2><Link className="small" href="/sales/autopilot">Autopilot settings →</Link></div>
      <div className="list">{AP.RULES.map((r) => <div className="li" key={r.key}><span className="grow"><b>{r.label}</b><small>{r.desc}</small></span><span className={r.locked ? "tag ink" : "tag ghost"}>{r.locked ? "Always on" : "Set in Autopilot"}</span></div>)}</div>
      <p className="small pad" style={{ margin: 0 }}>{AP.AUTO_OFF}</p>
    </section>
  );
  if (tab === "audit") {
    const rows = (await asOwner(actor, (q, t) => activity(q, t, { limit: 1000 }))).filter((r) => /approv|draft|reject|autopilot|summary|review|verif/i.test(r.action)).slice(0, 100);
    return <AuditList title="Decisions by people" rows={rows} empty="No review decisions yet." />;
  }
  const w = await AI.waiting(actor);
  const drafts = w.ok ? w.data.map((d) => ({ id: d.id, title: d.title, lead: d.lead, leadId: d.leadId, kind: d.kind })) : [];
  const qs = must(await S.reviewQueues(actor, { drafts }));
  return (
    <>
      <div className="kpis">{qs.slice(0, 4).map((q) => <Link key={q.key} className="kpi" href={q.href} style={ink}><span className="eyebrow">{q.label}</span><b className="num">{q.count}</b></Link>)}</div>
      {qs.map((q) => <section className="panel" key={q.key}><div className="panel-h"><h2 className="h2">{q.label} · {q.count}</h2>{q.count > 0 && <Link className="small" href={q.href}>Open →</Link>}</div>
        {q.items.length ? <div className="list">{q.items.slice(0, 5).map((x, i) => <Link key={i} className="li btnli" href={x.href} style={ink}><span className="grow"><b>{x.label}</b><small>{x.detail}</small></span><span className="btn ghost sm">Review</span></Link>)}</div>
          : <Empty title="Nothing waiting here" />}</section>)}
      <p className="small" style={{ margin: 0 }}>Always human: sending outreach, marking a deal won and changing a deal’s value are done by a person. Every action is labelled with who did it in <Link href="/app/activity">Activity</Link>.</p>
    </>
  );
}

// ---------- 2.21 Reports ----------

/** Reports tabs other than Salespeople. */
export async function ReportsTab({ actor, tab }: { actor: Actor; tab: string }) {
  if (tab === "exports") {
    const t = must(await S.teamSales(actor));
    const csv = [["Deal", "Account", "Owner", "Stage", "Next follow-up", "Value"], ...t.deals.map((d) => [d.name, d.company, d.owner, d.stageLabel, d.next ? shortDate(d.next) : "", d.valueCents ? money(d.valueCents) : ""])];
    return <section className="panel"><div className="panel-h"><h2 className="h2">Downloads</h2></div>
      <div className="list"><div className="li"><span className="grow"><b>All deals</b><small>{t.deals.length} {t.deals.length === 1 ? "deal" : "deals"} · owner, stage, next follow-up and value. No contact details.</small></span><DealsCsv rows={csv} /></div></div></section>;
  }
  const r = must(await S.salesReports(actor));
  if (tab === "executive") {
    const f = r.funnel;
    const steps: [string, number][] = [["Buying signals", f.signals], ["Companies", f.companies], ["Contacts revealed", f.revealed], ["Leads", f.leads], ["Contacted", f.contacted], ["Meetings", f.meetings], ["Won", f.won]];
    const max = Math.max(1, ...steps.map((s) => s[1]));
    return (
      <>
        <div className="kpis">
          <div className="kpi"><span className="eyebrow">Leads</span><b className="num">{f.leads}</b></div>
          <div className="kpi"><span className="eyebrow">Meetings</span><b className="num">{f.meetings}</b><span className="delta">{pct(f.meetings, f.leads)}% of leads</span></div>
          <div className="kpi"><span className="eyebrow">Won</span><b className="num">{money(f.wonCents)}</b><span className="delta">{f.won} {f.won === 1 ? "deal" : "deals"}</span></div>
        </div>
        <section className="panel"><div className="panel-h"><h2 className="h2">From signal to revenue</h2></div><div className="pad stack">{steps.map(([l, n]) => <Bar key={l} label={l} n={n} max={max} />)}</div></section>
      </>
    );
  }
  if (tab === "speed") return (
    <section className="panel"><div className="panel-h"><h2 className="h2">Speed to lead · last 30 days</h2><span className="small muted">Time from a lead being added to its first logged touch</span></div>
      {r.speed.length ? <div className="tbl-wrap" style={{ border: 0 }} role="region" aria-label="Speed to lead" tabIndex={0}><table className="tbl"><thead><tr><th>Salesperson</th><th className="r">New leads</th><th className="r">Median first touch</th><th className="r">Still waiting</th></tr></thead>
        <tbody>{r.speed.map((s) => <tr key={s.name}><td className="nm" style={{ whiteSpace: "nowrap" }}>{s.name}</td><td className="r num">{s.leads}</td><td className="r num">{s.medianHours == null ? "—" : s.medianHours < 1 ? `${Math.round(s.medianHours * 60)} min` : `${s.medianHours} h`}</td>
          <td className="r num">{s.waiting ? <span className="tag alert">{s.waiting}</span> : 0}</td></tr>)}</tbody></table></div>
        : <Empty title="No one on the sales team yet"><Link className="btn ghost sm" href="/app/team?invite=1">Invite a salesperson</Link></Empty>}</section>
  );
  if (tab === "providers") return (
    <section className="panel"><div className="panel-h"><h2 className="h2">Usage by kind of work · last 30 days</h2></div>
      {r.usage.length ? <div className="tbl-wrap" style={{ border: 0 }} role="region" aria-label="Usage" tabIndex={0}><table className="tbl"><thead><tr><th>Work</th><th className="r">Count</th><th className="r">Credits</th></tr></thead>
        <tbody>{r.usage.map((u) => <tr key={u.label}><td>{u.label}</td><td className="r num">{u.units.toLocaleString("en-US")}</td><td className="r num">{u.credits.toLocaleString("en-US")}</td></tr>)}</tbody></table></div>
        : <Empty title="No usage in the last 30 days"><span className="small">Lookups, calls, texts and assistant drafts appear here once used.</span></Empty>}
      <p className="small muted pad" style={{ margin: 0 }}>Prove and Launch picks the best source for each lookup and checks every result before you are charged.</p></section>
  );
  return (
    <section className="panel"><div className="panel-h"><h2 className="h2">Results by industry</h2></div>
      {r.industries.length ? <div className="tbl-wrap" style={{ border: 0 }} role="region" aria-label="Results by industry" tabIndex={0}><table className="tbl"><thead><tr><th>Industry</th><th className="r">Leads</th><th className="r">Interested</th><th className="r">Meetings</th><th className="r">Won</th><th className="r">Meeting rate</th></tr></thead>
        <tbody>{r.industries.map((i) => <tr key={i.industry}><td>{i.industry}</td><td className="r num">{i.leads}</td><td className="r num">{i.interested}</td><td className="r num">{i.meetings}</td><td className="r num">{i.won}</td><td className="r num">{pct(i.meetings, i.leads)}%</td></tr>)}</tbody></table></div>
        : <Empty title="No leads yet"><Link className="btn ghost sm" href="/sales/prospects">Find prospects</Link></Empty>}</section>
  );
}

// ---------- 2.22 Continuity ----------

/** Continuity tabs. */
export async function ContinuityTab({ actor, tab }: { actor: Actor; tab: string }) {
  if (tab === "transfer" || tab === "history") {
    const c = must(await S.continuity(actor));
    const history = c.history.map((h) => ({ id: h.id, from: h.from, to: h.to, reason: S.REASON_LABEL[h.reason as keyof typeof S.REASON_LABEL] ?? h.reason, lastDay: h.lastDay ? shortDate(h.lastDay) : "",
      count: h.count, when: shortDate(h.createdAt), undone: !!h.undoneAt, canUndo: h.canUndo }));
    if (tab === "transfer") return <Continuity people={c.people.map((p) => ({ id: p.id, name: p.name, active: p.active, open: p.open, accounts: p.accounts, value: money(p.valueCents) }))}
      history={history} reasons={S.TRANSFER_REASONS.map((r) => [r, S.REASON_LABEL[r]])} />;
    return (
      <section className="panel"><div className="panel-h"><h2 className="h2">Handover history</h2></div>
        {history.length ? <div className="list">{history.map((h) => <div className="li" key={h.id}><span className="grow"><b>{h.from} → {h.to}</b><small>{h.count} {h.count === 1 ? "lead" : "leads"} · {h.reason}{h.lastDay ? ` · last day ${h.lastDay}` : ""}</small></span>
          <span className="tiny muted">{h.when}</span>{h.undone && <span className="tag ghost">Undone</span>}</div>)}</div>
          : <Empty title="No handovers yet"><Link className="btn ghost sm" href="/app/sales/setup/continuity">Start a transfer</Link></Empty>}
      </section>
    );
  }
  const i = must(await S.continuityInsights(actor));
  if (tab === "memory") return (
    <section className="panel"><div className="panel-h"><h2 className="h2">Relationship memory</h2><span className="small muted">Open leads with the most history. It stays with the lead, whoever owns it.</span></div>
      {i.memory.length ? <div className="list">{i.memory.map((m) => <Link key={m.leadId} className="li btnli" href={`/sales/leads/${m.leadId}`} style={ink}>
        <span className="grow"><b>{m.lead}, {m.company}</b><small style={{ overflowWrap: "anywhere" }}>{m.owner} · {m.touches} {m.touches === 1 ? "touch" : "touches"}{m.lastNote ? ` · “${m.lastNote.slice(0, 120)}”` : ""}</small></span>
        <span className="tiny muted">{m.lastTouch ? when(m.lastTouch) : "—"}</span></Link>)}</div>
        : <Empty title="No open leads yet" />}
    </section>
  );
  return (
    <section className="panel"><div className="panel-h"><h2 className="h2">Coverage risk</h2><span className="small muted">Who might be leaving leads uncovered</span></div>
      {i.risk.length ? <div className="tbl-wrap" style={{ border: 0 }} role="region" aria-label="Coverage risk" tabIndex={0}><table className="tbl"><thead><tr><th>Salesperson</th><th className="r">Open leads</th><th className="r">Overdue</th><th>Why</th><th>Risk</th></tr></thead>
        <tbody>{i.risk.map((r) => <tr key={r.id}><td className="nm" style={{ whiteSpace: "nowrap" }}>{r.name}</td><td className="r num">{r.open}</td><td className="r num">{r.overdue}</td><td className="small">{r.why}</td>
          <td><span className={r.risk === "high" ? "tag alert" : r.risk === "medium" ? "tag ghost" : "tag ok"}>{r.risk === "high" ? "High" : r.risk === "medium" ? "Medium" : "Low"}</span></td></tr>)}</tbody></table></div>
        : <Empty title="No one on the sales team yet" />}
      <p className="small pad" style={{ margin: 0 }}>High risk? <Link href="/app/sales/setup/continuity">Move their open leads</Link> to someone else. Every call, note and stage change goes with the lead.</p>
    </section>
  );
}
