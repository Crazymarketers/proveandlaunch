/**
 * The Support access panel on the owner's Settings → Security tab. Its own file so the approval list can be
 * reused and tested apart from the rest of the settings screen.
 */
"use client";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { useRun } from "@/components/console/useRun";
import * as A from "../actions";

/** One support request as the owner's Settings → Security tab shows it. */
export type SupportRow = { id: string; reason: string; status: string; line: string; waiting: boolean };

const cls = (s: string) => "st " + (s === "Approved" || s === "Open" ? "ok" : s === "Waiting for your answer" ? "warn" : "off");

/**
 * Settings → Security: ProveAndLaunch support asking to look inside the business. The owner reads the reason and approves
 * or refuses. The server checks it's the owner, and the database only lets staff read the business's content while a
 * session the owner approved is open (migration 0053). Uses the existing panel, list and status styles: no new design.
 */
export function SupportAccessPanel({ rows }: { rows: SupportRow[] | null }) {
  const { fire, run, pending } = useRun();
  const { ask, dialog } = useConfirm();
  const approve = (r: SupportRow) => ask({ title: "Let Prove and Launch support look inside?", description: `Their reason: “${r.reason}”. They get read-only access for up to 60 minutes, opened within 24 hours. Every step is in Activity.`, verb: "Approve access" },
    () => run(A.decideSupportAccess({ id: r.id, approve: true })));
  return (
    <section className="panel" style={{ maxWidth: 720, marginTop: 20 }} aria-labelledby="sa-h">
      <div className="panel-h"><h2 className="h2" id="sa-h">Support access</h2></div>
      {rows === null ? (
        <div className="empty"><b className="h2">We couldn’t load support requests</b><span className="small">Nothing was lost. Refresh the page to try again.</span></div>
      ) : rows.length ? (
        <div className="list">
          {rows.map((r) => (
            <div className="li" key={r.id}><span className="grow"><b className="small">{r.reason}</b><small>{r.line}</small></span><span className={cls(r.status)}>{r.status}</span>
              {r.waiting && (
                <span className="row" style={{ gap: 6 }}>
                  <button type="button" className="btn ghost sm" disabled={pending} onClick={() => fire(A.decideSupportAccess({ id: r.id, approve: false }))}>Refuse</button>
                  <button type="button" className="btn ghost sm" disabled={pending} onClick={() => approve(r)}>Approve</button>
                </span>)}
            </div>))}
        </div>
      ) : (
        <div className="empty"><b className="h2">No requests</b><span className="small">If Prove and Launch support ever needs to look inside your business, you’ll be asked here first. They can’t see your data without your yes.</span></div>
      )}
      {dialog}
    </section>
  );
}
