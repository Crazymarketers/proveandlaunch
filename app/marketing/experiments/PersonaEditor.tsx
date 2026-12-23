/**
 * Edit one simulated person in a focus group (2026-12-11): the short name, role, age, place, company size, industry,
 * income, needs, habits and objections, and how they buy (part in the decision, what sets them looking, how they judge
 * options, what they use today, where they find out; finding IND-014). Lists are one item per line. The server checks the same limits as the builder
 * (research.approve, PersonaFieldsSchema), saves the change to the business's library too, and sends an approved group
 * back for approval. Errors are shown in place and nothing typed is lost.
 */
"use client";
import { useId, useState } from "react";
import type { FocusGroupView } from "@/products/prove/research";
import { editGroupPersona } from "../research/actions";

type P = FocusGroupView["personas"][number];
const FAILED = "That didn’t save. Nothing was lost; try again.";
const lines = (s: string) => s.split("\n").map((x) => x.trim()).filter(Boolean);
/** The parts a person can play in the decision, as in products/prove/research BUYING_ROLE_LABEL (a client file can't import it). */
const ROLES: [string, string][] = [["", "Not set"], ["decides", "Decides"], ["uses", "Uses it"], ["influences", "Influences"], ["doubts", "Likely to say no"]];

/** The edit form for one person. */
export function PersonaEditor({ experimentId, persona, onCancel, onSaved }: { experimentId: string; persona: P; onCancel: () => void; onSaved: () => void | Promise<void> }) {
  const uid = useId();
  const [f, setF] = useState({
    label: persona.label, role: persona.role, ageBand: persona.demographics.ageBand, location: persona.demographics.location,
    companySize: persona.demographics.companySize, industry: persona.demographics.industry, income: persona.income,
    needs: persona.needs.join("\n"), habits: persona.habits.join("\n"), objections: persona.objections.join("\n"),
    buyingRole: persona.profile.buyingRole as string, trigger: persona.profile.trigger, criteria: persona.profile.criteria.join("\n"),
    currentSolution: persona.profile.currentSolution, channels: persona.profile.channels.join("\n"),
  });
  const guess = (k: string) => persona.profile.assumed.includes(k as never);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => { setF({ ...f, [k]: e.target.value }); if (err) setErr(""); };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!f.label.trim() || !f.role.trim()) { setErr("Give this person a short name and a role."); return; }
    if (lines(f.needs).length > 8 || lines(f.habits).length > 8 || lines(f.objections).length > 8) { setErr("Keep each list to 8 lines or fewer."); return; }
    if (lines(f.criteria).length > 5 || lines(f.channels).length > 5) { setErr("Keep how they judge options and where they find out to 5 lines each."); return; }
    setBusy(true); setErr("");
    const r = await editGroupPersona(experimentId, persona.id, {
      label: f.label, role: f.role, income: f.income,
      demographics: { ageBand: f.ageBand, location: f.location, companySize: f.companySize, industry: f.industry },
      needs: lines(f.needs), habits: lines(f.habits), objections: lines(f.objections),
      // The server drops the "assumed" mark from anything changed here, so the list is sent as it was.
      profile: { buyingRole: f.buyingRole as "decides", trigger: f.trigger, criteria: lines(f.criteria), currentSolution: f.currentSolution, channels: lines(f.channels), assumed: persona.profile.assumed },
    }).catch(() => ({ ok: false as const, error: FAILED }));
    setBusy(false);
    if (!r.ok) { setErr(r.error ?? FAILED); return; }
    await onSaved();
  };

  const field = (k: "label" | "role" | "ageBand" | "location" | "companySize" | "industry" | "income", label: string, max: number) => (
    <div className="field" style={{ flex: "1 1 200px", minWidth: 0 }}>
      <label htmlFor={`${uid}-${k}`}>{label}</label>
      <input id={`${uid}-${k}`} className="input" value={f[k]} maxLength={max} onChange={set(k)} required={k === "label" || k === "role"} autoComplete="off" />
    </div>
  );
  const area = (k: "needs" | "habits" | "objections", label: string) => (
    <div className="field">
      <label htmlFor={`${uid}-${k}`}>{label}<span className="muted"> (one per line, up to 8)</span></label>
      <textarea id={`${uid}-${k}`} className="input" rows={4} value={f[k]} onChange={set(k)} />
    </div>
  );

  return (
    <form className="stack s8" onSubmit={save} aria-label={`Edit ${persona.label}`} aria-busy={busy}>
      <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>{field("label", "Short name", 120)}{field("role", "Role", 120)}</div>
      <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>{field("ageBand", "Age", 40)}{field("location", "Where they live", 80)}{field("income", "Income", 80)}</div>
      <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>{field("companySize", "Company size", 40)}{field("industry", "Industry", 80)}</div>
      {area("needs", "Needs")}
      {area("habits", "Habits")}
      {area("objections", "Likely objections")}
      <fieldset className="stack s8" style={{ border: 0, padding: 0, margin: 0 }}>
        <legend className="eyebrow" style={{ marginBottom: 4 }}>How they buy</legend>
        <span className="small muted">Details marked “Assumed” were a reasonable guess. Change one and it counts as yours.</span>
        <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
          <div className="field" style={{ flex: "1 1 200px", minWidth: 0 }}>
            <label htmlFor={`${uid}-buyingRole`}>Part in the decision{guess("buyingRole") && <span className="muted"> · Assumed</span>}</label>
            <select id={`${uid}-buyingRole`} className="select" value={f.buyingRole} onChange={set("buyingRole")}>{ROLES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
          </div>
          <div className="field" style={{ flex: "2 1 260px", minWidth: 0 }}>
            <label htmlFor={`${uid}-trigger`}>What sets them looking{guess("trigger") && <span className="muted"> · Assumed</span>}</label>
            <input id={`${uid}-trigger`} className="input" value={f.trigger} maxLength={200} onChange={set("trigger")} autoComplete="off" />
          </div>
        </div>
        <div className="field">
          <label htmlFor={`${uid}-currentSolution`}>What they use today{guess("currentSolution") && <span className="muted"> · Assumed</span>}</label>
          <input id={`${uid}-currentSolution`} className="input" value={f.currentSolution} maxLength={200} onChange={set("currentSolution")} autoComplete="off" />
        </div>
        <div className="field">
          <label htmlFor={`${uid}-criteria`}>How they judge options<span className="muted"> (one per line, up to 5){guess("criteria") && " · Assumed"}</span></label>
          <textarea id={`${uid}-criteria`} className="input" rows={3} value={f.criteria} onChange={set("criteria")} />
        </div>
        <div className="field">
          <label htmlFor={`${uid}-channels`}>Where they find out<span className="muted"> (one per line, up to 5){guess("channels") && " · Assumed"}</span></label>
          <textarea id={`${uid}-channels`} className="input" rows={3} value={f.channels} onChange={set("channels")} />
        </div>
      </fieldset>
      {err && <p className="ferr" role="alert" style={{ margin: 0 }}>{err}</p>}
      <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
        <span className="small muted grow">Saved to your persona library too. An approved group goes back for approval.</span>
        <button type="button" className="btn ghost" onClick={onCancel} disabled={busy}>Cancel</button>
        <button type="submit" className="btn lime" disabled={busy}>{busy ? "Saving…" : "Save this person"}</button>
      </div>
    </form>
  );
}
