/**
 * The buttons on one newsletter (client; BetaSMS spec phase 5b): Start for a draft (after a confirm that names the
 * credits), Stop while it can be stopped, and "Use again" for any newsletter. The server checks who may, the
 * approved address, the allowance and the balance, and charges in one database step.
 */
"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { useRun } from "@/components/console/useRun";
import { FormDialog, runForm } from "@/components/console/FormDialog";
import { copyNewsletter, startNewsletter, stopNewsletter } from "../../actions";

const n = (x: number) => x.toLocaleString("en-GB");

/** One primary action for the newsletter's state, with Stop and Use again beside it. */
export function NewsletterActions({ id, status, cost }: { id: string; status: "draft" | "sending" | "done" | "stopped"; cost: { total: number; balance: number; priced: boolean } | null }) {
  const { run, fire, pending } = useRun();
  const router = useRouter();
  const [confirm, setConfirm] = useState<"start" | "stop" | null>(null);
  const blocked = !!cost && (!cost.priced || cost.total > cost.balance);
  const again = () => fire(copyNewsletter({ id }), { onOk: (r) => { const to = (r.data as { id?: string } | undefined)?.id; if (to) router.push(`/sms/email/${to}`); } });
  return (
    <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
      {status === "draft" && <button type="button" className="btn lime" disabled={pending || blocked} onClick={() => setConfirm("start")}>Start sending</button>}
      {(status === "draft" || status === "sending") && <button type="button" className="btn ghost" disabled={pending} onClick={() => setConfirm("stop")}>{status === "draft" ? "Cancel draft" : "Stop sending"}</button>}
      {(status === "done" || status === "stopped") && <button type="button" className="btn lime" disabled={pending} onClick={again}>Use again</button>}
      {status === "sending" && <button type="button" className="btn ghost" disabled={pending} onClick={again}>Use again</button>}
      {confirm === "start" && cost && <FormDialog eyebrow="Email newsletters" title={`Start and pay ${n(cost.total)} credits?`} verb="Start sending" onClose={() => setConfirm(null)}
        onSubmit={() => runForm(run, startNewsletter({ id }), () => setConfirm(null))}>
        <p className="small">Every email is charged now and isn’t refunded if you stop later. Emails go out over the next few minutes.</p>
      </FormDialog>}
      {confirm === "stop" && <FormDialog eyebrow="Email newsletters" title={status === "draft" ? "Cancel this draft?" : "Stop sending?"} verb={status === "draft" ? "Cancel draft" : "Stop sending"} danger
        onClose={() => setConfirm(null)} onSubmit={() => runForm(run, stopNewsletter({ id }), () => setConfirm(null))}>
        <p className="small">{status === "draft" ? "Nothing has been charged. The draft is kept, stopped, in your list." : "Emails already sent stay sent; no more go out. Credits already charged aren’t refunded."}</p>
      </FormDialog>}
    </div>
  );
}
