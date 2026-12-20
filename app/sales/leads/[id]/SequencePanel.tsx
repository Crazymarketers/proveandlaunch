/**
 * The lead page's email sequence panel: this lead's sequences (pause, resume, remove) and putting them in a new one after
 * the rep has seen the sending limits and the unsubscribe rule. Activity from the sequence lands in History below.
 */
"use client";
import Link from "next/link";
import { useCallback } from "react";
import { useRouter } from "next/navigation";
import { useRun } from "@/components/console/useRun";
import { useConfirm } from "@/components/ui/ConfirmDialog";
import { SequenceStart } from "@/components/sales/SequenceStart";
import { changeSequence, sequenceReadiness, startSequence } from "../../actions";

/** What the sequence panel needs for one lead, shaped on the server. */
export type SequenceData = {
  mode: "own" | "platform" | "demo" | "none"; needsReconnect: boolean; liveUpdates: boolean; unreachable: boolean; blocked: string | null;
  sequences: { id: string; name: string; active: boolean }[]; rules: readonly string[];
  enrolments: { sequenceId: string; sequenceName: string; status: string; label: string; started: string }[];
} | null;

/** Start, pause, resume or remove a lead from an email sequence. */
export function SequencePanel({ leadId, name, data, isOwner }: { leadId: string; name: string; data: SequenceData; isOwner: boolean }) {
  const { run, fire, pending } = useRun();
  const { ask, dialog } = useConfirm();
  const router = useRouter();
  const load = useCallback((sequenceId: string) => sequenceReadiness({ leadId, sequenceId }), [leadId]);

  if (!data) {
    return (
      <section className="card" aria-labelledby="c-seq">
        <h2 id="c-seq">Email sequence</h2>
        <p className="ferr" role="alert" style={{ margin: 0 }}>We couldn’t load the sequences. Nothing was changed.</p>
        <button type="button" className="btn ghost sm" style={{ alignSelf: "flex-start" }} onClick={() => router.refresh()}>Try again</button>
      </section>
    );
  }
  const current = data.enrolments.filter((e) => e.status === "active" || e.status === "paused");
  const past = data.enrolments.filter((e) => !(e.status === "active" || e.status === "paused"));
  const remove = (e: { sequenceId: string; sequenceName: string }) => ask({ title: `Remove ${name} from “${e.sequenceName}”?`, danger: true, verb: "Remove from sequence",
    description: "No more emails from this sequence go to them. You can add them to a sequence again later." },
    () => run(changeSequence({ leadId, sequenceId: e.sequenceId, change: "remove" })));

  return (
    <section className="card" aria-labelledby="c-seq">
      <div className="row between" style={{ flexWrap: "wrap", gap: 8 }}>
        <h2 id="c-seq">Email sequence</h2>
        {data.mode !== "none" && data.mode !== "demo" && <span className="tag ghost">{data.liveUpdates ? "Live updates" : "Updates every 15 minutes"}</span>}
      </div>

      {data.mode === "none" ? (
        <div className="empty">
          <h3 className="h3">Email sequences aren’t connected</h3>
          <span className="small">{isOwner ? "Connect your sequence account in Company settings to add leads to sequences from here." : "Ask your owner to connect them in Company settings."}</span>
          {isOwner && <Link className="btn ghost sm" href="/app/settings?tab=connections">Open Company settings</Link>}
        </div>
      ) : (
        <>
          {data.needsReconnect && <p className="notice alert" role="note" style={{ margin: 0 }}>The sequence account needs reconnecting{isOwner ? <>. <Link href="/app/settings?tab=connections">Reconnect it in Company settings</Link>.</> : ". Ask your owner to reconnect it in Company settings."}</p>}
          {current.length > 0 && (
            <ul className="list" aria-label="Sequences this lead is in">
              {current.map((e) => (
                <li key={e.sequenceId} className="li" style={{ flexWrap: "wrap", gap: 8 }}>
                  <span className="small grow"><b>{e.sequenceName}</b> <span className="muted">· started {e.started.charAt(0).toLowerCase() + e.started.slice(1)}</span></span>
                  <span className={e.status === "active" ? "tag lime" : "tag"}>{e.label}</span>
                  {e.status === "active"
                    ? <button type="button" className="btn ghost sm" disabled={pending} onClick={() => fire(changeSequence({ leadId, sequenceId: e.sequenceId, change: "pause" }))}>Pause</button>
                    : <button type="button" className="btn ghost sm" disabled={pending || !!data.blocked} onClick={() => fire(changeSequence({ leadId, sequenceId: e.sequenceId, change: "resume" }))}>Resume</button>}
                  <button type="button" className="btn ghost sm" disabled={pending} onClick={() => remove(e)}>Remove</button>
                </li>
              ))}
            </ul>
          )}
          {past.length > 0 && <p className="small muted" style={{ margin: 0 }}>Earlier: {past.map((e) => `${e.sequenceName} (${e.label.toLowerCase()})`).join(", ")}</p>}
          {data.blocked ? <p className="notice" role="note" style={{ margin: 0 }}>{data.blocked}</p>
            : data.unreachable ? (
              <>
                <p className="ferr" role="alert" style={{ margin: 0 }}>The sequence service didn’t answer just now. Nothing was changed.</p>
                <button type="button" className="btn ghost sm" style={{ alignSelf: "flex-start" }} onClick={() => router.refresh()}>Try again</button>
              </>
            ) : (
              <SequenceStart id="lead" sequences={data.sequences.filter((s) => !current.some((e) => e.sequenceId === s.id))} rules={data.rules} demo={data.mode === "demo"}
                load={load} pending={pending} verb={current.length ? "Add to another sequence" : "Start sequence"}
                start={(sequenceId) => run(startSequence({ leadId, sequenceId, confirmed: true }))} />
            )}
        </>
      )}
      {dialog}
    </section>
  );
}
