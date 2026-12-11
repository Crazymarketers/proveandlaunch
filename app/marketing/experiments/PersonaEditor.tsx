"use client";
/**
 * Edit one simulated person in a focus group (2026-12-11): the short name, role, age, place, company size, industry,
 * income, needs, habits and objections. Lists are one item per line. The server checks the same limits as the builder
 * (research.approve, PersonaFieldsSchema), saves the change to the business's library too, and sends an approved group
 * back for approval. Errors are shown in place and nothing typed is lost.
 */

import { useId, useState } from "react";
import type { FocusGroupView } from "@/modules/research";
import { editGroupPersona } from "../research/actions";

type P = FocusGroupView["personas"][number];
const FAILED = "That didn’t save. Nothing was lost; try again.";
const lines = (s: string) => s.split("\n").map((x) => x.trim()).filter(Boolean);

/** The edit form for one person. */
export function PersonaEditor({ experimentId, persona, onCancel, onSaved }: { experimentId: string; persona: P; onCancel: () => void; onSaved: () => void | Promise<void> }) {
  const uid = useId();
  const [f, setF] = useState({
    label: persona.label, role: persona.role, ageBand: persona.demographics.ageBand, location: persona.demographics.location,
    companySize: persona.demographics.companySize, industry: persona.demographics.industry, income: persona.income,
    needs: persona.needs.join("\n"), habits: persona.habits.join("\n"), objections: persona.objections.join("\n"),
  });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => { setF({ ...f, [k]: e.target.value }); if (err) setErr(""); };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!f.label.trim() || !f.role.trim()) { setErr("Give this person a short name and a role."); return; }
    if (lines(f.needs).length > 8 || lines(f.habits).length > 8 || lines(f.objections).length > 8) { setErr("Keep each list to 8 lines or fewer."); return; }
    setBusy(true); setErr("");
    const r = await editGroupPersona(experimentId, persona.id, {
      label: f.label, role: f.role, income: f.income,
      demographics: { ageBand: f.ageBand, location: f.location, companySize: f.companySize, industry: f.industry },
      needs: lines(f.needs), habits: lines(f.habits), objections: lines(f.objections),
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
      {err && <p className="ferr" role="alert" style={{ margin: 0 }}>{err}</p>}
      <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
        <span className="small muted grow">Saved to your persona library too. An approved group goes back for approval.</span>
        <button type="button" className="btn ghost" onClick={onCancel} disabled={busy}>Cancel</button>
        <button type="submit" className="btn lime" disabled={busy}>{busy ? "Saving…" : "Save this person"}</button>
      </div>
    </form>
  );
}
