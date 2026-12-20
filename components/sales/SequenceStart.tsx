/**
 * Picking a sequence and confirming the sending rules before anyone is added. Shared by the lead page and the lists page.
 * The rep sees the connected mailboxes, the daily sending limit, what's left today and whether the sequence has an
 * unsubscribe link, then confirms; the server refuses a start without that confirmation, or without an unsubscribe link.
 */
"use client";
import { useEffect, useState } from "react";

/**
 * What a rep must see before starting a sequence: mailboxes, daily limit, what's left today and whether there is
 * an unsubscribe link.
 */
export type Readiness = { mailboxes: number; dailyLimit: number | null; remainingToday: number | null; unsubscribeLink: boolean };
type Res = { ok: true; message: string; data?: Record<string, unknown> } | { ok: false; error: string; field?: string };

/** Pick a sequence, check readiness, confirm and start (for one lead or a whole list). */
export function SequenceStart({ id, sequences, rules, demo, load, start, pending, verb, note, secondary }: {
  id: string; sequences: { id: string; name: string; active: boolean }[]; rules: readonly string[]; demo: boolean;
  load: (sequenceId: string) => Promise<Res>; start: (sequenceId: string) => Promise<string | void>; pending: boolean; verb: string; note?: string;
  /** Where the page already has its one primary action, this button is a plain one. */
  secondary?: boolean;
}) {
  const live = sequences.filter((s) => s.active);
  const [seq, setSeq] = useState("");
  const [ready, setReady] = useState<Readiness | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<{ field?: string; msg: string } | null>(null);
  const [agreed, setAgreed] = useState(false);

  useEffect(() => {
    if (!seq) return;
    let gone = false;
    load(seq).then((r) => {
      if (gone) return;
      if (r.ok) setReady(r.data as Readiness); else setErr({ msg: r.error });
    }, () => { if (!gone) setErr({ msg: "We couldn’t check that sequence just now. Try again." }); })
      .finally(() => { if (!gone) setLoading(false); });
    return () => { gone = true; };
  }, [seq, load]);

  function pick(v: string) { setSeq(v); setReady(null); setAgreed(false); setErr(null); setLoading(!!v); }

  async function submit() {
    setErr(null);
    if (!seq) { setErr({ field: "seq", msg: "Pick a sequence." }); return; }
    if (!agreed) { setErr({ field: "agree", msg: "Confirm the sending limits and the unsubscribe rule first." }); return; }
    const e = await start(seq);
    if (e) setErr({ msg: e }); else pick("");
  }

  if (!live.length) {
    return <p className="small muted" style={{ margin: 0 }}>{sequences.length ? "Every sequence is paused. Switch one on in your sequence account to use it here." : "There are no sequences in your account yet. Create one there and it appears here."}</p>;
  }
  const blockedByUnsub = ready && !ready.unsubscribeLink;
  const num = (n: number | null) => (n === null ? "Not shown" : n.toLocaleString());
  return (
    <div className="stack" style={{ gap: 12 }}>
      <div className="field">
        <label htmlFor={`${id}-seq`}>Sequence</label>
        <select id={`${id}-seq`} className="select" value={seq} onChange={(e) => pick(e.target.value)} aria-invalid={err?.field === "seq"} aria-describedby={err?.field === "seq" ? `${id}-seq-e` : undefined}>
          <option value="">Pick a sequence</option>
          {live.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
        {err?.field === "seq" && <p className="ferr" id={`${id}-seq-e`} role="alert">{err.msg}</p>}
      </div>
      {demo && <p className="notice" style={{ margin: 0 }}>Demo sequences. Nothing is sent to anyone.</p>}
      {loading && <div className="stack" style={{ gap: 8 }} aria-hidden="true"><div className="skel" style={{ width: "60%" }} /><div className="skel" style={{ width: "80%" }} /></div>}
      {loading && <span className="sr-only" role="status">Checking the sequence…</span>}
      {ready && (
        <section className="stack" style={{ gap: 8 }} aria-labelledby={`${id}-before`}>
          <h3 className="eyebrow" id={`${id}-before`} style={{ margin: 0 }}>Before it starts</h3>
          <div className="row-i"><span className="small muted">Sending mailboxes</span><b className="small">{ready.mailboxes}</b></div>
          <div className="row-i"><span className="small muted">Daily sending limit</span><b className="small">{num(ready.dailyLimit)}</b></div>
          <div className="row-i"><span className="small muted">Emails left today</span><b className="small">{num(ready.remainingToday)}</b></div>
          <div className="row-i"><span className="small muted">Unsubscribe link</span><b className="small">{ready.unsubscribeLink ? "In every email" : "Missing"}</b></div>
          {ready.mailboxes === 0 && <p className="notice alert" role="note" style={{ margin: 0 }}>No mailbox is sending for this sequence, so nothing will go out until one is connected to it.</p>}
          {ready.remainingToday === 0 && <p className="notice" role="note" style={{ margin: 0 }}>Today’s limit is used up. Emails wait until tomorrow’s allowance.</p>}
          {blockedByUnsub && <p className="notice alert" role="note" style={{ margin: 0 }}>This sequence has no unsubscribe link. Add one in the sequence’s settings before anyone can be added.</p>}
          <ul className="small" style={{ margin: 0, paddingLeft: 18, display: "grid", gap: 4 }}>{rules.map((r) => <li key={r}>{r}</li>)}</ul>
          {note && <p className="small muted" style={{ margin: 0 }}>{note}</p>}
          {!blockedByUnsub && (
            <label className="check">
              <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} aria-invalid={err?.field === "agree"} aria-describedby={err?.field === "agree" ? `${id}-agree-e` : undefined} />
              <span className="small">I’ve checked the sending limits, and every email has an unsubscribe link.</span>
            </label>
          )}
          {err?.field === "agree" && <p className="ferr" id={`${id}-agree-e`} role="alert">{err.msg}</p>}
        </section>
      )}
      {err && !err.field && <p className="ferr" role="alert">{err.msg}</p>}
      {(!ready || !blockedByUnsub) && (
        <button type="button" className={secondary ? "btn" : "btn lime"} style={{ alignSelf: "flex-start" }} onClick={submit} disabled={pending || loading || !ready}>{pending ? "Adding…" : verb}</button>
      )}
    </div>
  );
}
