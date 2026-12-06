"use client";
/**
 * The form for one sales setup screen (client).
 */

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Field } from "@/components/ui/Field";
import { useRun } from "@/components/console/useRun";
import { saveSection } from "./actions";
import { sectionOf, type FieldDef } from "./sections";

/**
 * The saved settings of one setup screen. Sends the whole section; the server checks every value.
 * only: show just these fields (a wizard step); the other saved values are sent back unchanged.
 * next: where to go after a successful save. submitLabel: the button text.
 */
export function SetupForm({ section, initial, savedAt, only, next, submitLabel }: { section: string; initial: Record<string, unknown>; savedAt: boolean; only?: string[]; next?: string; submitLabel?: string }) {
  const def = sectionOf(section)!;
  const router = useRouter();
  const shown = only ? def.fields.filter((f) => only.includes(f.k)) : def.fields;
  const { run, pending } = useRun();
  const [v, setV] = useState(initial);
  const [lines, setLines] = useState<Record<string, string>>(() =>
    Object.fromEntries(def.fields.filter((f) => f.type === "lines").map((f) => [f.k, ((initial[f.k] as string[]) ?? []).join("\n")])));
  const [err, setErr] = useState<{ field?: string; msg: string } | null>(null);
  const dirty = JSON.stringify(collect()) !== JSON.stringify(initial);

  function collect() {
    const out = { ...v };
    for (const [k, s] of Object.entries(lines)) out[k] = s.split("\n").map((x) => x.trim()).filter(Boolean);
    return out;
  }
  const set = (k: string, x: unknown) => { setV({ ...v, [k]: x }); if (err?.field === k) setErr(null); };

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    await run(saveSection({ section, data: collect() }), {
      onOk: () => { if (next) router.push(next); },
      onFail: (r) => { setErr({ field: r.field, msg: r.error }); if (r.field) setTimeout(() => document.getElementById(`f-${r.field}`)?.focus(), 30); },
    });
  }

  const input = (f: FieldDef) => {
    const fe = err?.field === f.k ? err.msg : undefined;
    if (f.type === "toggle") {
      const on = !!v[f.k];
      return (
        <div className="row between" key={f.k} style={{ gap: 16, flexWrap: "nowrap" }}>
          <span className="stack s4"><b className="small" id={`f-${f.k}-l`}>{f.label}</b>{f.help && <span className="tiny muted">{f.help}</span>}</span>
          <button type="button" id={`f-${f.k}`} className={"toggle" + (on ? " on" : "")} role="switch" aria-checked={on} aria-labelledby={`f-${f.k}-l`} onClick={() => set(f.k, !on)} />
        </div>
      );
    }
    if (f.type === "checks") {
      const cur = (v[f.k] as string[]) ?? [];
      return (
        <fieldset key={f.k} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
          <legend className="small" style={{ fontWeight: 600, marginBottom: 8, padding: 0 }}>{f.label}</legend>
          <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
            {f.options.map(([k, l]) => <button key={k} id={k === f.options[0][0] ? `f-${f.k}` : undefined} type="button" className={"chip" + (cur.includes(k) ? " on" : "")} aria-pressed={cur.includes(k)} onClick={() => set(f.k, cur.includes(k) ? cur.filter((x) => x !== k) : [...cur, k])}>{l}</button>)}
          </div>
          {fe && <p className="ferr" role="alert">{fe}</p>}
        </fieldset>
      );
    }
    return (
      <Field key={f.k} id={`f-${f.k}`} label={f.label} help={f.help} error={fe}>
        {(p) => f.type === "select" ? <select {...p} className="select" value={String(v[f.k])} onChange={(e) => set(f.k, e.target.value)}>{f.options.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
          : f.type === "number" ? <input {...p} className="input" type="number" inputMode="numeric" min={f.min} max={f.max} value={String(v[f.k] ?? "")} onChange={(e) => set(f.k, e.target.value === "" ? "" : Number(e.target.value))} style={{ maxWidth: 200 }} />
          : f.type === "textarea" ? <textarea {...p} className="textarea input" rows={3} maxLength={f.max} placeholder={f.placeholder} value={String(v[f.k] ?? "")} onChange={(e) => set(f.k, e.target.value)} />
          : f.type === "lines" ? <textarea {...p} className="textarea input" rows={3} placeholder={f.placeholder} value={lines[f.k]} onChange={(e) => { setLines({ ...lines, [f.k]: e.target.value }); if (err?.field === f.k) setErr(null); }} />
          : <input {...p} className="input" maxLength={f.max} placeholder={f.placeholder} value={String(v[f.k] ?? "")} onChange={(e) => set(f.k, e.target.value)} autoComplete="off" />}
      </Field>
    );
  };

  return (
    <form className="panel pad stack" style={{ gap: 20 }} onSubmit={submit} noValidate aria-label={`${def.nav} settings`}>
      {shown.map(input)}
      {err && !err.field && <p className="ferr" role="alert">{err.msg}</p>}
      <div className="row" style={{ gap: 12 }}>
        <button type="submit" className="btn lime" disabled={pending || (!dirty && !next)}>{pending ? "Saving…" : submitLabel ?? `Save ${def.nav.toLowerCase()}`}</button>
        <span className="small muted" aria-live="polite">{dirty ? "Unsaved changes" : savedAt ? "All changes saved" : "Defaults shown. Nothing saved yet."}</span>
      </div>
    </form>
  );
}
