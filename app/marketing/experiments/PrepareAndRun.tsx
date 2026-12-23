/**
 * Experiment preparation steps (client): build the focus group, wait while evidence and personas are prepared,
 * review, then accept the cost and run.
 */
"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { CostEstimate, FocusGroupView, Status } from "@/products/prove/research";
import { SimulatedLabel } from "@/components/research/Disclaimer";
import { num } from "@/shared/format";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { WhatsHappening } from "./WhatsHappening";
import { LivingTable } from "./LivingTable";
import { PersonaEditor } from "./PersonaEditor";
import { approveGroup, costEstimate, experimentStatus, focusGroup, prepareExperiment, removeGroupPersona, reopenGroup, runExperiment } from "../research/actions";

/** Which preparation step the experiment is on. */
export type Phase = "build" | "preparing" | "review" | "cost";
const POLL_MS = 4000;
const FAILED = "That didn’t go through. Nothing was lost; try again.";

/*
 * From a saved draft to a running experiment, through the shared research layer: build the focus group (evidence and
 * personas, in the background), review and approve it (marketing lead or owner), see the most it will cost, run.
 * Used by the new experiment wizard (its Personas, Cost and Run steps) and by an experiment's page, before its
 * first run and when it stopped or failed.
 */
/**
 * Everything between a saved draft and a running experiment, in one panel.
 * `ran` says a stopped or failed experiment already had an approved focus group: it goes straight to the cost, to run
 * again. Without it, the focus group is built again.
 * `onStarted` runs once the run has been accepted. On the experiment page it swaps this panel for live progress
 * straight away; without it (the wizard) we go to the experiment page.
 */
export function PrepareAndRun({ id, status: start, ran = false, canApprove, onPhase, onStarted }: { id: string; status: Status; ran?: boolean; canApprove: boolean; onPhase?: (p: Phase) => void; onStarted?: () => void | Promise<void> }) {
  const router = useRouter();
  const [status, setStatus] = useState<Status>(start);
  const [group, setGroup] = useState<FocusGroupView | null>(null);
  const [est, setEst] = useState<CostEstimate | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const { ask, dialog } = useConfirm();

  const again = ran && (status === "failed" || status === "cancelled");
  const phase: Phase = again ? "cost" : status === "preparing" ? "preparing" : status === "awaiting_approval" ? (group?.status === "approved" ? "cost" : "review") : "build";
  useEffect(() => { onPhase?.(phase); }, [phase, onPhase]);

  /** The focus group, and the estimate once it is approved. Fetches only; callers apply the result. */
  const fetchGroup = useCallback(async (): Promise<{ g?: FocusGroupView; e?: CostEstimate; error?: string }> => {
    const g = await focusGroup(id).catch(() => null);
    if (!g?.ok) return { error: g ? g.error : FAILED };
    if (g.data.status !== "approved") return { g: g.data };
    const e = await costEstimate(id).catch(() => null);
    return e?.ok ? { g: g.data, e: e.data } : { g: g.data, error: e ? e.error : FAILED };
  }, [id]);
  const apply = (r: { g?: FocusGroupView; e?: CostEstimate; error?: string }) => { if (r.g) setGroup(r.g); if (r.e) setEst(r.e); if (r.error) setErr(r.error); };
  const load = async () => apply(await fetchGroup());

  useEffect(() => {
    if ((status !== "awaiting_approval" && !again) || group) return;
    let live = true;
    fetchGroup().then((r) => { if (live) apply(r); });
    return () => { live = false; };
  }, [status, again, group, fetchGroup]);
  useEffect(() => {
    if (status !== "preparing") return;
    const t = setInterval(async () => {
      if (document.hidden) return;
      const r = await experimentStatus(id).catch(() => null);
      if (r?.ok) { setStatus(r.data.status); if (r.data.status === "failed") setErr(r.data.error ?? "Building the focus group didn’t work. Try again."); }
    }, POLL_MS);
    return () => clearInterval(t);
  }, [status, id]);

  const act = async (f: () => Promise<{ ok: boolean; error?: string }>, after: () => void | Promise<void>) => {
    setBusy(true); setErr("");
    const r = await f().catch(() => ({ ok: false, error: FAILED }));
    setBusy(false);
    if (!r.ok) { setErr(r.error ?? FAILED); return; }
    await after();
  };
  const build = () => act(() => prepareExperiment(id), () => setStatus("preparing"));
  const approve = () => act(() => approveGroup(id), load);
  /** Back from the cost step to the review, to change who is in the room before the run. */
  const reopen = () => act(() => reopenGroup(id), async () => { setEst(null); await load(); });
  const remove = (personaId: string, label: string) => ask({ title: `Take ${label} out of the focus group?`, description: "They stay in your persona library, so you can use them again later.", verb: "Take out", danger: true },
    async () => { const r = await removeGroupPersona(id, personaId).catch(() => ({ ok: false as const, error: FAILED })); if (!r.ok) return r.error; await load(); });
  const runIt = () => act(async () => {
    const r = await runExperiment(id, est!.estimateId);
    if (!r.ok) await load(); // the cost may have changed: show the new estimate
    return r;
  }, () => (onStarted ? onStarted() : router.push(`/marketing/experiments/${id}`)));

  return (
    <div className="stack s16" aria-busy={busy}>
      {phase === "build" && <>
        <h2 className="h2">Build the focus group</h2>
        <p style={{ margin: 0 }}>We gather evidence about your audience and draft a focus group of simulated people from it and from your own sales history. It takes a minute or two, and nothing runs until the group is approved.</p>
        <div className="row"><span className="sp" /><button type="button" className="btn lime" disabled={busy} onClick={build}>{busy ? "Starting…" : "Build focus group"}</button></div>
      </>}

      {phase === "preparing" && <>
        <h2 className="h2">Building the focus group</h2>
        <p role="status" style={{ margin: 0 }}>Reading your business, the local news and what people say online, then writing each simulated person. Every step shows in What’s happening as it happens. You can leave this page; the group waits for approval in Experiments.</p>
        <LivingTable id={id} status={status} />
      </>}

      {phase === "review" && <>
        <h2 className="h2">Review the focus group</h2>
        {!group ? <p role="status" className="small muted" style={{ margin: 0 }}>Loading the focus group…</p> : <>
          <p style={{ margin: 0 }}><b>{group.personas.length}</b> simulated people in {group.groups.length} {group.groups.length === 1 ? "group" : "groups"}: {group.groups.map((g) => `${g.name} (${g.count})`).join(", ")}.</p>
          <LivingTable id={id} status={status} />
          {group.plan && <PlanBox p={group.plan} />}
          {group.useCase && <UnderstoodBox u={group.useCase} id={id} />}
          {group.local && <LocalBox l={group.local} />}
          {group.discussion && <HeardBox d={group.discussion} />}
          <PeopleByGroup personas={group.personas} groups={group.groups} row={(p, i) => (
            <details key={p.id} style={{ borderTop: i ? "1px solid #E4E2DB" : undefined }}>
              <summary style={{ padding: "12px 16px", cursor: "pointer", minHeight: 44 }}><b>{p.label}</b> <span className="small muted">· {[p.role, p.groupName].filter((x, k, a) => x && a.indexOf(x) === k && !p.label.startsWith(x)).join(" · ")}</span> <SimulatedLabel kind="persona" />{p.fitNote && <span className="tag alert" style={{ marginLeft: 6 }}>Check fit</span>}</summary>
              <div className="stack s8 small" style={{ padding: "0 16px 14px" }}>
                {p.fitNote && <span role="note"><b>Check this group:</b> {p.fitNote}</span>}
                <span className="muted">{[p.demographics.ageBand, p.demographics.location, p.demographics.companySize, p.demographics.industry].filter(Boolean).join(" · ")}</span>
                {p.voice && <VoiceNote v={p.voice} />}
                {p.needs.length > 0 && <span><b>Needs:</b> {p.needs.join("; ")}</span>}
                {p.habits.length > 0 && <span><b>Habits:</b> {p.habits.join("; ")}</span>}
                {p.objections.length > 0 && <span><b>Likely objections:</b> {p.objections.join("; ")}</span>}
                {p.evidence.length > 0 && <span><b>Based on:</b> {p.evidence.slice(0, 4).map((e, k) => <span key={k}>{k ? "; " : ""}{e.url ? <a href={e.url} target="_blank" rel="noreferrer noopener">{e.title}</a> : e.title}{e.publishedAt ? ` (${e.publishedAt})` : ""}</span>)}</span>}
                {p.origin === "edited" && <span className="muted">Edited by your team.</span>}
                {canApprove && editing !== p.id && <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                  <button type="button" className="btn" onClick={() => setEditing(p.id)}>Edit this person</button>
                  <button type="button" className="btn ghost" disabled={busy || group.personas.length <= group.limits.min} onClick={() => remove(p.id, p.label)}>Take out of the group</button>
                </div>}
                {canApprove && editing === p.id && <PersonaEditor experimentId={id} persona={p} onCancel={() => setEditing(null)} onSaved={async () => { setEditing(null); await load(); }} />}
              </div>
            </details>)} />
          {group.guide?.length > 0 && <GuideBox steps={group.guide} />}
          {canApprove
            ? <div className="row"><span className="small muted">The group the engine receives is frozen when you approve it.</span><span className="sp" /><button type="button" className="btn lime" disabled={busy} onClick={approve}>{busy ? "Approving…" : "Approve focus group"}</button></div>
            : <div className="notice" role="note"><span className="grow">A marketing lead or the owner approves the focus group. It’s waiting for them in Experiments, and you can run it once it’s approved.</span></div>}
        </>}
      </>}

      {phase === "cost" && <>
        <h2 className="h2">{again ? "Run it again" : "What it costs"}</h2>
        {again && <p style={{ margin: 0 }}>The same brief and the same approved focus group. Nothing you set up was lost.</p>}
        {!est ? <p role="status" className="small muted" style={{ margin: 0 }}>Working out the cost…</p> : <>
          <div className="kpis k3">
            <div className="kpi"><span className="eyebrow">Up to</span><b className="num">{num(est.credits)}</b><span className="delta">credits, held when it starts</span></div>
            <div className="kpi"><span className="eyebrow">Focus group</span><b className="num">{num(est.personas)}</b><span className="delta">personas</span></div>
            <div className="kpi"><span className="eyebrow">Discussion</span><b className="num">{est.rounds}</b><span className="delta">{est.rounds === 1 ? "round" : "rounds"}</span></div>
          </div>
          <p className="small muted" style={{ margin: 0 }}>Credits it doesn’t use come back when it finishes, and all of them if it fails. Results come from a simulated audience: a guide to test with real customers, not a promise of what they’ll do.</p>
          <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>{canApprove && !again && <button type="button" className="btn ghost" disabled={busy} onClick={reopen}>Change the focus group</button>}<span className="sp" /><button type="button" className="btn lime" disabled={busy} onClick={runIt}>{busy ? "Starting…" : again ? "Run experiment again" : "Run experiment"}</button></div>
        </>}
      </>}

      {err && <p className="ferr" role="alert">{err}</p>}
      {/* Behind the scenes, live: files, each step, the background worker's turn. Looks again when the screen moves on or an action fails. */}
      <WhatsHappening id={id} refreshKey={`${status}:${group?.status ?? ""}:${err}`} />
      {dialog}
    </div>
  );
}

/** "Who's in the room and why": each group's part in the decision and the reason it's there. */
type Person = FocusGroupView["personas"][number];
/** People shown per group before "Show all". */
export const FIRST_SHOWN = 6;

/**
 * The people in the room, one collapsible section per group with its count and its mix of mindsets, and only the first
 * few people of each group until asked for the rest. A 50-person room used to be one long list (live test 2026-12-11).
 * Small rooms (12 people or fewer) open every group.
 */
export function PeopleByGroup({ personas, groups, row }: { personas: Person[]; groups: { name: string; count: number }[]; row: (p: Person, i: number) => ReactNode }) {
  const names = groups.length ? groups.map((g) => g.name) : [...new Set(personas.map((p) => p.groupName))];
  const small = personas.length <= 12;
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [all, setAll] = useState<Record<string, boolean>>({});
  return (
    <div className="stack s8">
      {names.map((name) => {
        const people = personas.filter((p) => p.groupName === name);
        if (!people.length) return null;
        const isOpen = open[name] ?? small;
        const shown = all[name] ? people : people.slice(0, FIRST_SHOWN);
        const mix = mindsetMix(people);
        const id = `grp-${name.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`;
        return (
          <div key={name} className="panel">
            <button type="button" className="row" aria-expanded={isOpen} aria-controls={id} onClick={() => setOpen({ ...open, [name]: !isOpen })}
              style={{ width: "100%", padding: "12px 16px", minHeight: 44, background: "none", border: 0, textAlign: "left", cursor: "pointer", gap: 8, flexWrap: "wrap" }}>
              <b>{name}</b><span className="tag">{people.length} {people.length === 1 ? "person" : "people"}</span>
              {mix && <span className="small muted">{mix}</span>}<span className="sp" /><span className="small" aria-hidden>{isOpen ? "Hide" : "Show"}</span>
            </button>
            {isOpen && <div id={id}>
              {shown.map((p, i) => row(p, i))}
              {people.length > FIRST_SHOWN && <div className="row" style={{ padding: "8px 16px 12px", borderTop: "1px solid #E4E2DB" }}>
                <button type="button" className="btn ghost sm" onClick={() => setAll({ ...all, [name]: !all[name] })}>{all[name] ? `Show the first ${FIRST_SHOWN}` : `Show all ${people.length}`}</button></div>}
            </div>}
          </div>);
      })}
    </div>
  );
}

/** "12 sceptics · 10 need proof" style summary from the mindset part of each label ("Role · Mindset"). */
export function mindsetMix(people: Pick<Person, "label">[]): string {
  const counts = new Map<string, number>();
  for (const p of people) { const m = p.label.split(" · ")[1]; if (m) counts.set(m, (counts.get(m) ?? 0) + 1); }
  return [...counts].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([m, n]) => `${n} ${m.toLowerCase()}`).join(" · ");
}

/** The discussion guide the approver signs off with the people, in the order the group runs. */
function GuideBox({ steps }: { steps: FocusGroupView["guide"] }) {
  return (
    <section className="panel pad stack s8 small" aria-labelledby="guide-h">
      <h3 className="h3" id="guide-h" style={{ margin: 0 }}>How the discussion will run</h3>
      <ol className="stack s8" style={{ margin: 0, paddingLeft: 20 }}>
        {steps.map((s) => (
          <li key={s.step}><b>{s.step}.</b> {s.detail}
            {s.questions && <ul style={{ margin: "4px 0 0", paddingLeft: 18 }}>{s.questions.map((q) => <li key={q}>{q}</li>)}</ul>}
          </li>))}
      </ol>
    </section>
  );
}

function PlanBox({ p }: { p: NonNullable<FocusGroupView["plan"]> }) {
  return (
    <section className="panel pad stack s8 small" aria-labelledby="plan-h">
      <div className="row between" style={{ flexWrap: "wrap", gap: 8 }}><h3 className="h3" id="plan-h" style={{ margin: 0 }}>Who’s in the room and why</h3><span className="muted">{p.basisLabel}</span></div>
      {p.note && <span role="note">{p.note}</span>}
      {p.groups.map((g) => (
        <div key={g.name} className="row" style={{ gap: 8, alignItems: "baseline", flexWrap: "wrap" }}>
          <span className="eyebrow" style={{ minWidth: 150 }}>{g.kindLabel}</span>
          <span className="grow" style={{ minWidth: 0 }}><b>{g.name}</b> ({g.count}). {g.why}</span>
        </div>))}
    </section>
  );
}

/** "What's in the local news": the country, what it keeps coming back to, and a few headlines with links. */
function LocalBox({ l }: { l: NonNullable<FocusGroupView["local"]> }) {
  return (
    <section className="panel pad stack s8 small" aria-labelledby="local-h">
      <h3 className="h3" id="local-h" style={{ margin: 0 }}>What’s in the local news in {l.country}</h3>
      {l.themes.length > 0 && <span>People there are reading about <b>{l.themes.join(", ")}</b>, so the simulated people carry those worries.</span>}
      <ul style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 4 }}>
        {l.headlines.map((h) => <li key={h.url}><a href={h.url} target="_blank" rel="noreferrer noopener">{h.title}</a>{h.publishedAt ? <span className="muted"> ({h.publishedAt})</span> : null}</li>)}
      </ul>
    </section>
  );
}

/** "What people are saying": where we listened (by kind of place, never the platform), how much, and how it was read. */
function HeardBox({ d }: { d: NonNullable<FocusGroupView["discussion"]> }) {
  const where = d.country ? ` in ${d.country}` : "";
  return (
    <section className="panel pad stack s8 small" aria-labelledby="heard-h">
      <div className="row between" style={{ flexWrap: "wrap", gap: 8 }}><h3 className="h3" id="heard-h" style={{ margin: 0 }}>What people are saying</h3><span className="muted">{d.basisLabel}</span></div>
      {d.total === 0
        ? <span>We didn’t find public discussion about this{where} yet, so these people are written from your brief, your audience and your sales history.</span>
        : <span>We read <b>{d.total}</b> public {d.total === 1 ? "post" : "posts"}{where} from {d.placesText}{d.voices ? <> and found <b>{d.voices}</b> distinct {d.voices === 1 ? "voice" : "voices"}</> : null}.{d.topThemes.length ? ` Most talk about ${d.topThemes.join(", ")}.` : ""}</span>}
      {d.thin && d.total > 0 && <span className="muted">That’s not much to go on, so treat these people as a starting point.</span>}
      {d.failed > 0 && <span className="muted">Some places couldn’t be reached this time.</span>}
      <span className="muted">We keep what was said and a link to it, never who said it. Posts are deleted after 30 days.</span>
    </section>
  );
}

/** The real voice behind a simulated person, with a few of their own words. */
function VoiceNote({ v }: { v: NonNullable<FocusGroupView["personas"][number]["voice"]> }) {
  return (
    <span className="stack s4">
      <span><b>Written from:</b> {v.label} (about {Math.round(v.share * 100)}% of what we read)</span>
      {v.praises.length > 0 && <span><b>They praise:</b> {v.praises.join("; ")}</span>}
      {v.criticises.length > 0 && <span><b>They criticise:</b> {v.criticises.join("; ")}</span>}
      {v.quotes.slice(0, 2).map((q, k) => <span key={k} className="muted">“{q.text.length > 220 ? q.text.slice(0, 219) + "…" : q.text}” <a href={q.url} target="_blank" rel="noreferrer noopener">Source</a>{q.publishedAt ? ` (${q.publishedAt})` : ""}</span>)}
    </span>
  );
}

const RISK = { low: "Low", medium: "Medium", high: "High" } as const;
const PRICE = { low: "Low", mid: "Mid", high: "High", unknown: "Not stated" } as const;
const MARKET = { b2b: "Sold to businesses", b2c: "Sold to people for themselves", unknown: "Not clear yet" } as const;

/** "What we understood about your business": read before any persona was written, so mistakes are caught before approval. */
function UnderstoodBox({ u, id }: { u: NonNullable<FocusGroupView["useCase"]>; id: string }) {
  const row = (label: string, v: string | string[]) => {
    const text = Array.isArray(v) ? v.join("; ") : v;
    return text ? <div className="row" style={{ gap: 8, alignItems: "baseline", flexWrap: "wrap" }}><span className="eyebrow" style={{ minWidth: 150 }}>{label}</span><span className="grow" style={{ minWidth: 0 }}>{text}</span></div> : null;
  };
  return (
    <section className="panel pad stack s8 small" aria-labelledby="uc-h">
      <div className="row between" style={{ flexWrap: "wrap", gap: 8 }}><h3 className="h3" id="uc-h" style={{ margin: 0 }}>What we understood about your business</h3><span className="muted">{u.basisLabel}</span></div>
      {row("What you sell", u.offer)}
      {row("What it replaces", u.replaces)}
      {row("Who pays", u.buyers)}
      {row("Who uses it", u.users)}
      {row("What starts a search", u.triggers)}
      {row("What they want done", u.jobs)}
      {row("Market", `${MARKET[u.market]}${u.country ? ` · ${u.country}` : ""}`)}
      {row("Switching risk · price", `${RISK[u.switchRisk]} · ${PRICE[u.priceLevel]}`)}
      <span className="muted">Something wrong? <Link href={`/marketing/research/new?from=${encodeURIComponent(id)}`}>Start again with this brief</Link> and say it in your brief.</span>
    </section>
  );
}
