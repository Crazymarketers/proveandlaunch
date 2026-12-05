"use client";
/**
 * The marketing research budget panel (client): what's left this month, and the owner's control to set it.
 */

import { useState, type FormEvent } from "react";
import { useRun } from "@/components/console/useRun";
import * as A from "./actions";

/** This month's research budget. Everyone in marketing sees what's left; only the owner sets it. */
export function BudgetPanel({ limit, spent, left, resets, canSet }: { limit: number | null; spent: number; left: number | null; resets: string; canSet: boolean }) {
  const { run, pending } = useRun();
  const [v, setV] = useState(limit === null ? "" : String(limit));
  const [err, setErr] = useState("");
  const pct = limit ? Math.min(100, Math.round((spent / Math.max(1, limit)) * 100)) : 0;
  const save = async (e: FormEvent) => {
    e.preventDefault();
    const t = v.trim();
    if (t && !/^\d+$/.test(t)) { setErr("Enter a whole number of credits, or leave it empty for no limit."); document.getElementById("bud")?.focus(); return; }
    await run(A.setBudget({ monthlyCredits: t ? Number(t) : null }), { onFail: (r) => setErr(r.error) });
  };
  return (
    <section className="panel" id="budget" aria-labelledby="p-budget">
      <div className="panel-h"><h2 className="h2" id="p-budget">Research budget</h2><span className="small muted">Resets {resets}</span></div>
      <div className="pad stack">
        {limit === null ? <span className="small">No monthly limit. Research is limited only by the business’s credits.</span> : (
          <>
            <div className="kv"><span>Left this month</span><b className="num">{(left ?? 0).toLocaleString("en-US")} of {limit.toLocaleString("en-US")}</b></div>
            <div role="progressbar" aria-label="Research budget used" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} style={{ height: 8, background: "#E4E2DB", borderRadius: 4 }}>
              <span style={{ display: "block", height: 8, width: `${pct}%`, background: pct >= 90 ? "#111" : "#D5F500", borderRadius: 4 }} />
            </div>
            <span className="small muted">A run that would go over needs a marketing lead’s approval first.</span>
          </>
        )}
        {canSet && (
          <form className="stack" onSubmit={save} noValidate>
            <div className="field">
              <label htmlFor="bud">Monthly research credits</label>
              <input id="bud" className="input" inputMode="numeric" value={v} onChange={(e) => { setV(e.target.value); setErr(""); }} placeholder="e.g. 2000" aria-invalid={!!err} aria-describedby={err ? "bude" : "budh"} autoComplete="off" />
              {err ? <p className="ferr" id="bude" role="alert">{err}</p> : <span className="small muted" id="budh">Leave empty for no limit. Only you can change this.</span>}
            </div>
            <div className="row"><button className="btn ghost sm" type="submit" disabled={pending} aria-busy={pending}>Save budget</button></div>
          </form>
        )}
      </div>
    </section>
  );
}
