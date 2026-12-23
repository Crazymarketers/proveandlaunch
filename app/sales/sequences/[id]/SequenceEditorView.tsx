/**
 * Design: Follow-up sequences → Edit (3.15), client part. Each step has a day, a channel and a message; the owner adds,
 * removes and reorders by day, then saves. Problems are checked again on the server before anything is written to
 * the sequencer. Salespeople see the same screen read-only.
 */
"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import type { SequenceEditor } from "@/products/launch/sales";
import { saveSequence, setSequenceActive } from "../../workspace-actions";

type Step = { day: number | ""; channel: "email" | "call" | "text"; message: string };
type Props = { ed: SequenceEditor; readOnly: boolean; stopRules: { l: string; d: string }[]; channels: [string, string][] };

/** The sequence editor: steps, timing, channels and stop rules. */
export function SequenceEditorView({ ed, readOnly, stopRules, channels }: Props) {
  const router = useRouter();
  const confirm = useConfirm();
  const { run, fire, pending } = useRun();
  const [steps, setSteps] = useState<Step[]>(ed.steps ?? []);
  const [name, setName] = useState(ed.name);
  const [err, setErr] = useState("");
  const [dirty, setDirty] = useState(false);
  const locked = !ed.canEdit || readOnly;
  const demo = ed.editing === "demo";

  const change = (i: number, patch: Partial<Step>) => { setSteps(steps.map((s, j) => (j === i ? { ...s, ...patch } : s))); setDirty(true); setErr(""); };
  const add = () => {
    if (steps.length >= ed.limits.maxSteps) return;
    const last = steps.at(-1);
    setSteps([...steps, { day: Math.min(ed.limits.maxDay, (typeof last?.day === "number" ? last.day : 0) + 3), channel: "email", message: "" }]);
    setDirty(true);
  };
  const remove = (i: number) => confirm.ask({ title: `Remove step ${i + 1}?`, description: "It’s removed when you save. People already past this step aren’t affected.", verb: "Remove step", danger: true },
    async () => { setSteps(steps.filter((_, j) => j !== i)); setDirty(true); });

  async function save() {
    setErr("");
    const e = await run(saveSequence({ sequenceId: ed.id, name: demo ? name : undefined, steps: steps.map((s) => ({ day: s.day === "" ? -1 : s.day, channel: s.channel, message: s.message })) }),
      { onOk: () => { setDirty(false); router.refresh(); } });
    if (e) setErr(e);
  }

  return (
    <div className="stack s20">
      <div className="row between" style={{ flexWrap: "wrap", gap: 8 }}>
        <Link className="btn ghost sm" href="/sales/sequences">← Sequence library</Link>
        <span className="row" style={{ gap: 8 }}>
          <span className={ed.active ? "tag lime" : "tag ghost"}>{ed.active ? "Active" : "Paused"}</span>
          {demo && ed.canEdit && <button type="button" className="btn ghost sm" disabled={pending || readOnly}
            onClick={() => fire(setSequenceActive({ sequenceId: ed.id, active: !ed.active }), { onOk: () => router.refresh() })}>{ed.active ? "Pause sequence" : "Turn on"}</button>}
        </span>
      </div>
      <div className="pg-h">
        <span className="eyebrow">Sequences · Editor</span>
        <h1>{ed.name} · {ed.steps ? `${ed.steps.length} step${ed.steps.length === 1 ? "" : "s"}` : "steps in your sequencer"}</h1>
        <p>The steps every new lead in this sequence goes through. It always stops when they reply, book a meeting or opt out.</p>
      </div>

      {ed.editing === "none" || !ed.steps ? (
        <div className="panel"><div className="empty"><b>Steps are edited in your sequencer</b><span className="small">Your email sequencer doesn’t let us change steps from here. Open its own app to edit them; the numbers here keep updating.</span>
          <Link className="btn sm" href="/sales/sequences">Back to the library</Link></div></div>
      ) : (
        <div className="panel pad">
          {!ed.canEdit && <div className="notice" style={{ marginBottom: 14 }}><span>Only the owner changes sequences. You can see the steps here.</span></div>}
          {demo && ed.canEdit && (
            <div className="field" style={{ maxWidth: 420, marginBottom: 14 }}><label htmlFor="seq-name">Sequence name</label>
              <input id="seq-name" className="input" value={name} maxLength={ed.limits.maxName} disabled={locked} onChange={(e) => { setName(e.target.value); setDirty(true); }} /></div>
          )}
          <ol className="stack" style={{ listStyle: "none", margin: 0, padding: 0 }} aria-label="Steps">
            {steps.map((s, i) => (
              <li key={i} className="seq-step">
                <span className="seq-pill"><b>{i + 1}</b>Day {s.day === "" ? "–" : s.day}</span>
                <div>
                  <div className="seq-fields">
                    <select className="select" aria-label={`Step ${i + 1} channel`} value={s.channel} disabled={locked} onChange={(e) => change(i, { channel: e.target.value as Step["channel"] })}>
                      {channels.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                    </select>
                    <input className="input" type="number" inputMode="numeric" min={0} max={ed.limits.maxDay} aria-label={`Step ${i + 1} day`} value={s.day} disabled={locked}
                      onChange={(e) => change(i, { day: e.target.value === "" ? "" : Math.trunc(Number(e.target.value)) })} />
                  </div>
                  <textarea className="textarea" rows={2} style={{ minHeight: 44, paddingTop: 10, resize: "vertical" }} aria-label={`Step ${i + 1} message`} value={s.message} maxLength={ed.limits.maxChars} disabled={locked}
                    placeholder={s.channel === "call" ? "What to cover on the call" : s.channel === "text" ? "Hi [first name]… Reply STOP to opt out." : "Hi [first name], …"} onChange={(e) => change(i, { message: e.target.value })} />
                </div>
                {!locked ? <button type="button" className="btn sm" onClick={() => remove(i)} aria-label={`Remove step ${i + 1}`}>Remove</button> : <span />}
              </li>
            ))}
          </ol>
          {!steps.length && <div className="empty"><b>No steps yet</b><span className="small">Add the first step to start.</span></div>}
          <div className="row between" style={{ marginTop: 14, flexWrap: "wrap", gap: 8 }}>
            {!locked ? <button type="button" className="btn" onClick={add} disabled={steps.length >= ed.limits.maxSteps}>+ Add step</button> : <span />}
            <span className="tiny muted">Merge fields: [first name] [company] [signal] [rep name]. AI personalises each message from the signal and past calls. Emails get the unsubscribe footer automatically; call and text steps become tasks for the rep, and texts go only to people who agreed to texts.</span>
          </div>
        </div>
      )}

      <div className="panel pad">
        <b className="h2">Stop rules</b>
        <div style={{ marginTop: 8 }}>
          {stopRules.map((r) => (
            <div key={r.l} className="rule-row"><span className="small"><b>Stop when {r.l.toLowerCase()}</b><br /><span className="muted">{r.d}</span></span><span className="tag ok">Always on</span></div>
          ))}
        </div>
      </div>

      <div className="panel pad stack s8">
        <span className="eyebrow">This sequence{ed.stats.enrolled ? "" : " · nobody added yet"}</span>
        <span className="small">{ed.stats.sending} sending now · {ed.stats.enrolled} added in all · reply rate {ed.stats.replyRate ?? "—"}{ed.stats.replyRate !== null ? "%" : ""} · meeting rate {ed.stats.meetingRate ?? "—"}{ed.stats.meetingRate !== null ? "%" : ""}</span>
      </div>

      {ed.canEdit && ed.steps && (
        <div className="row" style={{ justifyContent: "flex-end", gap: 12, flexWrap: "wrap" }}>
          {err && <span className="small" role="alert" style={{ color: "var(--alert)" }}>{err}</span>}
          {dirty && !err && <span className="small muted">Unsaved changes</span>}
          <button type="button" className="btn lime" disabled={pending || readOnly || !dirty} onClick={save}>Save sequence</button>
        </div>
      )}
      {confirm.dialog}
    </div>
  );
}
