/**
 * Design: Autopilot (3.3), client part. Tabs: approval queue, autonomy matrix, guardrails, live activity and capacity,
 * plus the "AI auto follow-up presets" dialog. Every button calls a server action that checks permission again;
 * auto-send is off, so nothing reaches a prospect until a person presses Approve.
 */
"use client";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { useToast } from "@/components/ui/Toast";
import { AutoFollowUpDialog, type AfuPreset } from "@/components/sales/AutoFollowUpDialog";
import * as A from "./actions";

type Level = "off" | "suggest" | "approve" | "auto";
const LVL: Record<Level, string> = { off: "Off", suggest: "Suggest", approve: "Approve", auto: "Auto" };
const RANK: Record<Level, number> = { off: 0, suggest: 1, approve: 2, auto: 3 };
const FEED_CLS: Record<string, string> = { Automatic: "tag ink", Approved: "tag lime", Drafted: "tag", Rejected: "tag" };
const FILTERS = ["All", "Emails", "SMS", "Reply", "Meeting", "Stage"];

type Item = { id: string; type: string; title: string; meta: string; subject: string; body: string; why: string; okLabel: string; filter: string; editable: boolean; sms: boolean; leadId: string };
type Props = {
  tab: string; business: string; me: string; readOnly: boolean;
  settings: { paused: boolean; ceiling: Record<string, Level>; mine: Record<string, Level>; limits: Record<string, number>; rules: Record<string, boolean>; presets: AfuPreset[]; maxTouches: number; digest: { email: boolean; drafts: boolean }; canManage: boolean };
  actions: { key: string; label: string; desc: string; opts: Level[]; sends: boolean }[];
  limits: { key: string; label: string; unit: string; min: number; max: number }[];
  rules: { key: string; label: string; desc: string; locked: boolean }[];
  autoOff: string;
  queue: Item[];
  feed: { k: string; t: string; s: string; w: string }[];
  today: { l: string; v: number }[];
  capacity: { id: string; name: string; calls: number; followUps: number; replies: number; hours: string; equiv: number; bottleneck: string }[];
  running: number; baseline: number;
};

/** Characters and how many texts an SMS takes (GSM 160/153, otherwise 70/67). */
function smsLen(b: string) {
  const plain = !/[^\n\r -~£€éèàñäöü]/.test(b), n = b.length, one = plain ? 160 : 70, many = plain ? 153 : 67, k = n <= one ? 1 : Math.ceil(n / many);
  return `${n} characters · ${k} ${k === 1 ? "text" : "texts"}`;
}

/**
 * Autopilot settings (3.3): how far each action may go, the limits and rules, and the approval queue. Sends never go
 * past Approve.
 */
export function AutopilotView(p: Props) {
  const router = useRouter();
  const path = usePathname();
  const toast = useToast();
  const { run, fire, pending } = useRun();
  const { ask, dialog } = useConfirm();
  const s = p.settings;
  const owner = s.canManage;
  const on = !s.paused;
  const tab = ["queue", "auto", "guard", "activity", "cap"].includes(p.tab) ? p.tab : "queue";
  const [qF, setQF] = useState("All");
  const [sel, setSel] = useState<Record<string, boolean>>({});
  const [editing, setEditing] = useState<Record<string, boolean>>({});
  const [bodies, setBodies] = useState<Record<string, string>>({});
  const [lim, setLim] = useState<Record<string, number>>(s.limits);
  const [afu, setAfu] = useState(false);
  const go = (t: string) => router.replace(`${path}?tab=${t}`, { scroll: false });

  const items = p.queue.filter((q) => qF === "All" || q.filter === qF);
  const selIds = p.queue.filter((q) => sel[q.id]).map((q) => q.id);
  const waiting = p.queue.length;
  const today = Object.fromEntries(p.today.map((t) => [t.l, t.v]));
  const digest = on
    ? `Today: ${today["Drafted today"] ?? 0} drafted, ${today["Approved today"] ?? 0} approved by a person, ${today["Rejected today"] ?? 0} rejected. ${waiting} ${waiting === 1 ? "draft needs" : "drafts need"} a person. Auto-send is off.`
    : "Nothing new is prepared while paused. Drafts already here still wait for approval.";
  const blocked = () => { if (p.readOnly) { toast("Your account is read-only, so nothing can be sent until the payment is sorted."); return true; } return false; };

  const body = (q: Item) => bodies[q.id] ?? q.body;
  const changed = (q: Item) => bodies[q.id] !== undefined && bodies[q.id] !== q.body;
  async function approve(q: Item) {
    if (blocked()) return;
    await fire(A.approveDraft({ suggestionId: q.id, body: changed(q) ? bodies[q.id] : undefined }), { onOk: () => { setSel((x) => ({ ...x, [q.id]: false })); setEditing((x) => ({ ...x, [q.id]: false })); } });
  }
  async function toggleEdit(q: Item) {
    if (!editing[q.id]) { setEditing({ ...editing, [q.id]: true }); return; }
    if (changed(q)) { const e = await run(A.editDraft({ suggestionId: q.id, body: bodies[q.id] })); if (e) { toast(e); return; } }
    setEditing({ ...editing, [q.id]: false });
  }
  function rejectOne(q: Item) {
    ask({ title: "Reject this draft?", description: `${q.type} · ${q.title}. Nothing is sent and it leaves the queue.`, verb: "Reject draft", danger: true },
      async () => run(A.rejectDraft({ suggestionId: q.id })));
  }
  function bulk() {
    if (!selIds.length || blocked()) return;
    ask({ title: `Approve ${selIds.length} selected?`, description: "Each draft is checked against the send window and today’s limits, then sent as written. Any that can’t go stay in the queue.", verb: `Approve ${selIds.length}` },
      async () => run(A.approveDrafts({ ids: selIds }), { onOk: () => setSel({}) }));
  }
  function toggleRun() {
    if (on) ask({ title: "Pause Autopilot for the whole team?", description: "Nothing new is drafted or suggested while paused. Drafts already in the queue stay until someone decides.", verb: "Pause Autopilot" },
      async () => run(A.setPaused({ paused: true })));
    else fire(A.setPaused({ paused: false }));
  }
  function pickLevel(key: string, level: Level, above: boolean) {
    if (above) { toast(level === "auto" ? p.autoOff : "Above the company ceiling"); return; }
    fire(A.setAutonomy({ action: key, level }));
  }
  function saveLimit(key: string) {
    if (!owner || lim[key] === s.limits[key]) return;
    fire(A.saveGuardrails({ limits: { [key]: lim[key] } }), { onFail: () => setLim(s.limits) });
  }

  const tabs: [string, string, string][] = [["queue", "Approval queue", String(waiting)], ["auto", "Autonomy", ""], ["guard", "Guardrails", ""], ["activity", "Live activity", ""], ["cap", "Capacity", ""]];
  return (
    <div className="stack s20">
      <section className="panel ink pad-l row between" style={{ gap: 24 }}>
        <div className="stack s8" style={{ maxWidth: 640 }}>
          <span className="eyebrow">{owner ? `Autopilot · ${p.business}` : `My Autopilot · ${p.me}`}</span>
          <h1 className="display d-m" style={{ color: "#F8F7F4" }}>{on ? (owner ? "Working for the whole team." : "Working alongside you.") : "Autopilot is paused."}</h1>
          <p className="small" style={{ color: "#BDBDB3" }}>{digest}</p>
        </div>
        <div className="stack s8" style={{ alignItems: "flex-end" }}>
          <span className={"pill " + (on ? "live" : "paused")}>{on && <span className="pulse" />}{on ? "Running within guardrails" : "Paused"}</span>
          <button type="button" className="btn lime sm" onClick={() => setAfu(true)}>✦ AI auto follow-up presets</button>
          {owner && <button type="button" className={"btn sm" + (on ? "" : " lime")} onClick={toggleRun} disabled={pending}>{on ? "Pause Autopilot" : "Resume Autopilot"}</button>}
          <button type="button" className="btn sm" style={{ borderColor: "#3A3A35" }} onClick={() => go("queue")}>{waiting} waiting for approval</button>
        </div>
      </section>

      <div className="tabs" role="tablist">
        {tabs.map(([k, l, c]) => <button key={k} type="button" role="tab" aria-selected={tab === k} className={"tab" + (tab === k ? " on" : "")} onClick={() => go(k)}>{l}{c && <span className="num">{c}</span>}</button>)}
      </div>

      {tab === "queue" && (
        <div className="stack">
          <div className="row between">
            <div className="seg" style={{ flexWrap: "wrap" }}>{FILTERS.map((f) => <button key={f} type="button" className={qF === f ? "on" : ""} aria-pressed={qF === f} onClick={() => setQF(f)}>{f}</button>)}</div>
            <span className="row" style={{ gap: 6 }}>
              <button type="button" className="btn ghost sm" onClick={() => setSel(Object.fromEntries(items.map((q) => [q.id, true])))} disabled={!items.length}>Select all</button>
              <button type="button" className={"btn sm lime" + (selIds.length && !p.readOnly ? "" : " dis")} onClick={bulk} aria-disabled={!selIds.length || p.readOnly}>Approve {selIds.length} selected</button>
            </span>
          </div>
          {items.map((q) => (
            <article className="panel" key={q.id}>
              <div className="panel-h">
                <span className="row" style={{ gap: 10 }}>
                  <input type="checkbox" checked={!!sel[q.id]} onChange={() => setSel({ ...sel, [q.id]: !sel[q.id] })} aria-label={`Select ${q.type} ${q.title}`} style={{ width: 18, height: 18, accentColor: "#111" }} />
                  <span className="tag">{q.type}</span><b className="small"><Link href={`/sales/leads/${q.leadId}`}>{q.title}</Link></b>
                </span>
                <span className="tiny muted">{q.sms ? `${q.meta} · ${smsLen(body(q))}` : q.meta}</span>
              </div>
              <div className="pad stack s8">
                {q.subject && !q.sms && <span className="small"><b>Subject:</b> {q.subject}</span>}
                {editing[q.id]
                  ? <textarea className="textarea" style={{ minHeight: 120 }} value={body(q)} maxLength={q.sms ? 640 : 5000} onChange={(e) => setBodies({ ...bodies, [q.id]: e.target.value })} aria-label="Edit draft" />
                  : <div className="small" style={{ whiteSpace: "pre-line", background: "#FCFBF9", border: "1px solid #E4E2DB", borderRadius: 3, padding: 12 }}>{body(q)}</div>}
                <div className="row between">
                  <span className="small muted"><span className="tag syn">Why</span> {q.why}</span>
                  <span className="row" style={{ gap: 6 }}>
                    <button type="button" className="btn sm lime" onClick={() => approve(q)} disabled={pending}>{q.okLabel}</button>
                    {q.editable && <button type="button" className="btn ghost sm" onClick={() => toggleEdit(q)}>{editing[q.id] ? "Done" : "Edit"}</button>}
                    <button type="button" className="btn quiet sm" onClick={() => rejectOne(q)}>Reject</button>
                  </span>
                </div>
              </div>
            </article>
          ))}
          {!items.length && (
            <div className="panel empty"><span className="display d-s">Inbox zero for approvals.</span>
              <span className="small">{qF === "All" ? "New drafts appear here as calls end and replies arrive." : `Nothing in ${qF} right now.`}</span>
              {qF !== "All" && <button type="button" className="btn ghost sm" onClick={() => setQF("All")}>Show all drafts</button>}</div>
          )}
        </div>
      )}

      {tab === "auto" && (
        <div className="stack">
          <div className="notice"><span>{owner ? "You set the company ceiling. Reps can choose less autonomy for themselves, never more. " : "Your settings apply to your leads only. Greyed options are above the company ceiling. "}{p.autoOff}</span></div>
          <div className="tbl-wrap" role="region" aria-label="What Autopilot may do" tabIndex={0}><table className="tbl">
            <thead><tr><th>Action</th><th>What Autopilot does</th><th>Autonomy</th><th>Company ceiling</th></tr></thead>
            <tbody>
              {p.actions.map((a) => {
                const cur = owner ? s.ceiling[a.key] : s.mine[a.key];
                const ceil = s.ceiling[a.key];
                return (
                  <tr key={a.key}>
                    <td className="nm">{a.label}</td><td className="small muted">{a.desc}</td>
                    <td><div className="seg">{a.opts.map((o) => {
                      const above = (a.sends && o === "auto") || (!owner && RANK[o] > RANK[ceil]);
                      return <button key={o} type="button" className={(cur === o ? "on" : "") + (above ? " dis" : "")} aria-pressed={cur === o} aria-disabled={above}
                        title={above ? (o === "auto" && a.sends ? p.autoOff : "Above the company ceiling") : ""} onClick={() => cur !== o && pickLevel(a.key, o, above)}>{LVL[o]}</button>;
                    })}</div></td>
                    <td><span className={"tag" + (ceil === "auto" ? " ink" : "")}>{LVL[ceil]}</span></td>
                  </tr>
                );
              })}
            </tbody>
          </table></div>
          <div className="legend"><span><b>Off</b> · never</span><span><b>Suggest</b> · shows an idea</span><span><b>Approve</b> · drafts it, a person sends</span><span><b>Auto</b> · does it within guardrails, logged</span></div>
        </div>
      )}

      {tab === "guard" && (
        <div className="split">
          <div className="panel pad">
            <div className="g2" style={{ gap: 14 }}>
              {p.limits.map((l) => (
                <div className="field" key={l.key}><label htmlFor={`lim-${l.key}`}>{l.label}</label>
                  <div className="row" style={{ flexWrap: "nowrap" }}>
                    <input id={`lim-${l.key}`} className="input num" type="number" min={l.min} max={l.max} value={lim[l.key]} disabled={!owner}
                      onChange={(e) => setLim({ ...lim, [l.key]: Number(e.target.value) })} onBlur={() => saveLimit(l.key)} />
                    <span className="small muted" style={{ whiteSpace: "nowrap" }}>{l.unit}</span>
                  </div></div>
              ))}
            </div>
            {!owner && <p className="tiny muted" style={{ marginTop: 12 }}>Only the owner changes guardrails.</p>}
          </div>
          <div className="panel list">
            {p.rules.map((x) => {
              const v = x.locked || !!s.rules[x.key];
              return (
                <div className="li" key={x.key}><span className="grow"><b className="small">{x.label}</b><small>{x.desc}</small></span>
                  {x.locked ? <span className="tag ink">Always on</span>
                    : <button type="button" className={"toggle" + (v ? " on" : "")} role="switch" aria-checked={v} aria-label={x.label}
                      onClick={() => owner ? fire(A.saveGuardrails({ rules: { [x.key]: !v } })) : toast("Only the owner changes guardrails")} />}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {tab === "activity" && (
        <div className="split">
          <div className="panel">
            <div className="panel-h"><h3 className="h2">Live activity</h3><span className="small muted">Every action labelled automatic, drafted or approved</span></div>
            <div className="list">
              {p.feed.map((f, i) => <div className="li" key={i}><span className={FEED_CLS[f.k] ?? "tag"} style={{ width: 104, justifyContent: "center" }}>{f.k}</span><span className="grow"><b className="small">{f.t}</b><small>{f.s}</small></span><span className="tiny muted">{f.w}</span></div>)}
              {!p.feed.length && <div className="li"><span className="grow small muted">Nothing yet. Briefs, drafts and approvals show here as they happen.</span></div>}
            </div>
          </div>
          <div className="stack">
            <div className="kpis" style={{ gridTemplateColumns: "1fr 1fr" }}>{p.today.map((k) => <div className="kpi" key={k.l}><span className="eyebrow">{k.l}</span><b>{k.v}</b></div>)}</div>
            <div className="panel pad stack s8"><span className="eyebrow">Daily digest</span>
              <span className="small">Your choices are saved. Digest emails start once platform email is switched on for your business.</span>
              <label className="check small"><input type="checkbox" checked={s.digest.email} onChange={() => fire(A.saveDigest({ ...s.digest, email: !s.digest.email }))} />Email digest</label>
              <label className="check small"><input type="checkbox" checked={s.digest.drafts} onChange={() => fire(A.saveDigest({ ...s.digest, drafts: !s.digest.drafts }))} />Include drafts waiting for approval</label>
            </div>
          </div>
        </div>
      )}

      {tab === "cap" && (
        <div className="stack">
          <div className="tbl-wrap" role="region" aria-label="Team capacity" tabIndex={0}><table className="tbl">
            <thead><tr><th>Representative</th><th className="r">Calls connected / day</th><th className="r">Follow-ups / day</th><th className="r">Replies handled / day</th><th className="r">Hours saved / week</th><th className="r">Rep-equivalents</th><th>Bottleneck</th></tr></thead>
            <tbody>
              {p.capacity.map((c) => <tr key={c.id}><td className="nm">{c.name}</td><td className="r num">{c.calls}</td><td className="r num">{c.followUps}</td><td className="r num">{c.replies}</td><td className="r num">{c.hours}</td><td className="r"><b className="num">{c.equiv}</b></td><td className="small">{c.bottleneck}</td></tr>)}
              {!p.capacity.length && <tr><td colSpan={7} className="small muted">No salespeople yet. Invite your team from the business dashboard.</td></tr>}
            </tbody>
          </table></div>
          <p className="tiny muted">Rep-equivalents compare each rep’s meaningful touches to a manual baseline of {p.baseline} a day. Illustrative until 30 days of measured data.</p>
        </div>
      )}

      <AutoFollowUpDialog open={afu} onClose={() => setAfu(false)} presets={s.presets} maxTouches={s.maxTouches} canManage={owner} running={p.running} me={p.me} />
      {dialog}
    </div>
  );
}
