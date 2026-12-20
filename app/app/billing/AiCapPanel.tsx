"use client";
import { useState } from "react";
import { Field } from "@/components/ui/Field";
import { useRun } from "@/components/console/useRun";
import * as A from "../actions";
import { num } from "@/shared/format";

/**
 * Billing → "AI limit": the owner's monthly cap on AI drafts (AI layer map R4 part 3; owner's choice 2026-12-14:
 * the owner sets it, no cap by default). Part of page `/app/billing`, which checks `billing.manage` on the server;
 * the action checks it again. Uses the page's existing panel, bar and field styles: no new look.
 */

/** What the panel shows: the cap (null = none), this month's AI credits, and the warning and reached flags. */
export type AiCapView = { cap: number | null; used: number; warn: boolean; reached: boolean };

/** The panel. Empty state is "no limit"; errors show on the field; the action's result shows as a toast. */
export function AiCapPanel(p: AiCapView) {
  const { run, pending } = useRun();
  const [value, setValue] = useState(p.cap === null ? "" : String(p.cap));
  const [err, setErr] = useState<string | null>(null);
  const save = async () => {
    if (pending) return; // a second Enter while saving would save (and audit) twice
    const n = Number(value);
    if (value.trim() === "" || !Number.isInteger(n) || n < 1) { setErr("Enter a whole number of credits, like 200."); return; }
    const e = await run(A.setAiMonthlyCap({ cap: n }));
    setErr(e ?? null);
  };
  const remove = async () => { if (pending) return; const e = await run(A.setAiMonthlyCap({ cap: null })); if (!e) setValue(""); setErr(e ?? null); };
  const pct = p.cap ? Math.min(100, Math.round((p.used / p.cap) * 100)) : 0;
  return (
    <section className="panel" aria-labelledby="bill-ai"><div className="panel-h"><h2 className="h2" id="bill-ai">AI limit</h2></div>
      <div className="pad stack">
        {p.cap === null ? (
          <><b className="num" style={{ fontSize: 26 }}>No limit</b>
            <span className="small muted">{num(p.used)} AI credits used this month. Set a limit to stop AI drafts and call summaries for the rest of the month once it’s reached.</span></>
        ) : (
          <><b className="num" style={{ fontSize: 26 }}>{num(p.used)} of {num(p.cap)}</b>
            <div className={"bar tall" + (p.warn ? " alert" : "")} role="img" aria-label={`${num(p.used)} of ${num(p.cap)} AI credits used this month`}><span style={{ width: `${pct}%` }} /></div>
            {p.reached ? <span className="small" role="status"><b>Limit reached.</b> AI drafts and call summaries are paused until the 1st. Raise the limit to carry on.</span>
              : p.warn ? <span className="small" role="status"><b>80% of your limit used.</b> AI drafts and call summaries stop at {num(p.cap)} credits. Raise the limit to keep going.</span>
              : <span className="small muted">AI credits used this month. AI drafts and call summaries stop when the limit is reached.</span>}</>
        )}
        <Field id="ai-cap" label="Monthly AI limit (credits)" error={err ?? undefined}>
          {(f) => <input {...f} className="input" type="number" inputMode="numeric" min={1} max={10_000_000} step={1} value={value} style={{ maxWidth: 200 }}
            onChange={(e) => { setValue(e.target.value); setErr(null); }} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void save(); } }} />}
        </Field>
        <button type="button" className="btn ghost" disabled={pending} onClick={save}>Save limit</button>
        {p.cap !== null && <button type="button" className="btn ghost" disabled={pending} onClick={remove}>Remove limit</button>}
      </div>
    </section>
  );
}
