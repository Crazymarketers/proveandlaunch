"use client";
/**
 * Pipeline stage control (client): move a lead to another stage, asking for a reason when it's lost.
 */

import { useState, type FormEvent } from "react";
import { Drawer } from "@/components/business/Drawer";
import { Field } from "@/components/ui/Field";
import { useRun } from "@/components/console/useRun";
import { moveStage } from "@/app/sales/actions";

/** Pipeline stages and their labels, in order. */
export const STAGES: [string, string][] = [["new", "New"], ["contacted", "Contacted"], ["meeting", "Meeting booked"], ["proposal", "Proposal sent"], ["won", "Won"], ["lost", "Lost"]];
/** The label for a stage key. */
export const stageLabel = (k: string) => STAGES.find(([s]) => s === k)?.[1] ?? k;

type Lead = { id: string; name: string; valueCents: number };

/**
 * Moving a lead between stages. Won asks for the deal value and lost asks why, in a drawer; other stages move at once.
 * Returns `move` for buttons, selects and drops, plus the drawer to render.
 */
export function useStageMove() {
  const { run, pending } = useRun();
  const [ask, setAsk] = useState<{ lead: Lead; stage: "won" | "lost" } | null>(null);
  const [value, setValue] = useState("");
  const [reason, setReason] = useState("");
  const [err, setErr] = useState<{ field?: string; msg: string } | null>(null);

  function move(lead: Lead, stage: string) {
    if (stage === "won" || stage === "lost") {
      setValue(lead.valueCents ? String(lead.valueCents / 100) : ""); setReason(""); setErr(null); setAsk({ lead, stage });
      return;
    }
    void run(moveStage({ leadId: lead.id, stage: stage as "new" }));
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!ask) return;
    const v = value.trim() === "" ? undefined : Number(value.replace(/[$,\s]/g, ""));
    if (ask.stage === "won" && (v === undefined || !Number.isFinite(v) || v < 0)) { setErr({ field: "value", msg: "Enter the deal value in dollars, like 4800." }); return; }
    if (ask.stage === "lost" && !reason.trim()) { setErr({ field: "lostReason", msg: "Say why it was lost." }); return; }
    const msg = await run(moveStage({ leadId: ask.lead.id, stage: ask.stage, value: ask.stage === "won" ? v : undefined, lostReason: ask.stage === "lost" ? reason : undefined }),
      { onOk: () => setAsk(null), onFail: (r) => setErr({ field: r.field, msg: r.error }) });
    if (msg) setErr((cur) => cur ?? { msg });
  }

  const drawer = (
    <Drawer open={!!ask} onClose={() => setAsk(null)} title={ask?.stage === "won" ? `Mark ${ask.lead.name} as won` : `Mark ${ask?.lead.name ?? ""} as lost`} onSubmit={submit} focusId={ask?.stage === "won" ? "won-value" : "lost-reason"}>
      {ask?.stage === "won" ? (
        <Field label="Deal value (USD)" id="won-value" error={err?.field === "value" ? err.msg : undefined} help="What the customer will pay. It counts toward this month’s results.">
          {(p) => <input {...p} className="input" inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} placeholder="4800" />}
        </Field>
      ) : (
        <Field label="Why was it lost?" id="lost-reason" error={err?.field === "lostReason" ? err.msg : undefined} help="One line. The team uses this to learn what to change.">
          {(p) => <input {...p} className="input" maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Chose a cheaper option" />}
        </Field>
      )}
      {err && !err.field && <p className="ferr" role="alert">{err.msg}</p>}
      <div className="row">
        <button type="submit" className="btn lime" disabled={pending}>{pending ? "Saving…" : ask?.stage === "won" ? "Mark as won" : "Mark as lost"}</button>
        <button type="button" className="btn ghost" onClick={() => setAsk(null)}>Cancel</button>
      </div>
    </Drawer>
  );
  return { move, drawer, pending };
}
