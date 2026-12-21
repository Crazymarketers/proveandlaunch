/**
 * The buttons on one voice send (client; BetaSMS spec phase 5a): Start for a draft (after a confirm that names the
 * credits), Stop while it can still be stopped, and "send again" to those who didn't answer once it's over. The server
 * checks who may, the price, the allowance and the balance, and charges in one database step.
 */
"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { useRun } from "@/components/console/useRun";
import { FormDialog, runForm } from "@/components/console/FormDialog";
import { resendVoice, startVoiceSend, stopVoiceSend } from "../../actions";

const n = (x: number) => x.toLocaleString("en-GB");

/** One primary action for the send's state, and Stop beside it. */
export function SendActions({ id, status, again, cost }: { id: string; status: "draft" | "running" | "done" | "stopped"; again: number;
  cost: { total: number; balance: number; unpriced: number } | null }) {
  const { run, fire, pending } = useRun();
  const router = useRouter();
  const [confirm, setConfirm] = useState<"start" | "stop" | null>(null);
  const blocked = !!cost && (cost.unpriced > 0 || cost.total > cost.balance);
  return (
    <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
      {status === "draft" && <button type="button" className="btn lime" disabled={pending || blocked} onClick={() => setConfirm("start")}>Start calls</button>}
      {(status === "draft" || status === "running") && <button type="button" className="btn ghost" disabled={pending} onClick={() => setConfirm("stop")}>{status === "draft" ? "Cancel draft" : "Stop calls"}</button>}
      {(status === "done" || status === "stopped") && again > 0 && <button type="button" className="btn lime" disabled={pending}
        onClick={() => fire(resendVoice({ id }), { onOk: (r) => { const to = (r.data as { id?: string } | undefined)?.id; if (to) router.push(`/sms/voice/${to}`); } })}>Send again to {n(again)}</button>}
      {confirm === "start" && cost && <FormDialog eyebrow="Voice SMS" title={`Start and pay ${n(cost.total)} credits?`} verb="Start calls" onClose={() => setConfirm(null)}
        onSubmit={() => runForm(run, startVoiceSend({ id }), () => setConfirm(null))}>
        <p className="small">Every call is charged now, answered or not, and isn’t refunded if you stop later. Calls go out between 08:00 and 20:00.</p>
      </FormDialog>}
      {confirm === "stop" && <FormDialog eyebrow="Voice SMS" title={status === "draft" ? "Cancel this draft?" : "Stop these calls?"} verb={status === "draft" ? "Cancel draft" : "Stop calls"} danger
        onClose={() => setConfirm(null)} onSubmit={() => runForm(run, stopVoiceSend({ id }), () => setConfirm(null))}>
        <p className="small">{status === "draft" ? "Nothing has been charged. The draft is kept, stopped, in your list." : "Calls already ringing finish; no more go out. Credits already charged aren’t refunded."}</p>
      </FormDialog>}
    </div>
  );
}
