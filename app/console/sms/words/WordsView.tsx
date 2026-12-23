/**
 * Console spam and blocked words (client): the list, what each word does, and the forms to add or remove one. The
 * server checks every change and writes the audit entry; this file only gathers the input.
 */
"use client";
import { useState, type ReactNode } from "react";
import { useRun } from "@/components/console/useRun";
import { FormDialog, runForm, type FormError } from "@/components/console/FormDialog";
import type { SpamStopped, WordAction, WordRule } from "@/products/messaging/messaging";
import { addWordRule, removeWordRule } from "../actions";

/** What each action does, in the words the super admin reads. */
const ACTION: Record<WordRule["action"], { label: string; does: string; tone: string }> = {
  spam: { label: "Spam: charge, don't send", does: "Accepted and charged, then marked undelivered. Never sent to a partner.", tone: "bad" },
  block: { label: "Refuse", does: "Refused before it is accepted, so the business isn't charged.", tone: "warn" },
  hold: { label: "Hold for review", does: "Kept until you release or refuse it in the console.", tone: "warn" },
  warn: { label: "Warn in red", does: "Sent as normal, but shown in red in the business's message box with your reason, so they decide. The only kind businesses can see.", tone: "off" },
};
const n = (x: number) => x.toLocaleString("en-GB");

/** Renders the word list. */
export function WordsView({ rules, stopped, tabs }: { rules: WordRule[]; stopped: SpamStopped; tabs: ReactNode }) {
  const { run } = useRun();
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<WordRule | null>(null);
  const spam = rules.filter((r) => r.action === "spam").length;
  const where = (r: WordRule) => (r.appliesTo === "sender" ? "Sender name" : "Message text") + (r.country ? ` · ${r.country}` : "");
  return (
    <>
      <div className="ph"><div className="ph-l"><span className="eyebrow">SMS gateway</span><h1 className="display d-m">Spam &amp; blocked words</h1>
        <p className="lede">Words no business may send. Only you see this list; businesses can&apos;t add to it or read it.</p></div>
        <div className="ph-r"><button type="button" className="btn lime" onClick={() => setAdding(true)}>Add a word</button></div></div>
      {tabs}
      <div className="kpis k4">
        <div className="kpi"><span className="eyebrow">Spam words</span><b>{n(spam)}</b><span className="delta">charge, don&apos;t send</span></div>
        <div className="kpi"><span className="eyebrow">Other rules</span><b>{n(rules.length - spam)}</b><span className="delta">refuse or hold</span></div>
        <div className="kpi"><span className="eyebrow">Stopped (24 hours)</span><b>{n(stopped.lastDay)}</b><span className="delta">charged, not sent</span></div>
        <div className="kpi"><span className="eyebrow">Stopped (30 days)</span><b>{n(stopped.last30Days)}</b><span className="delta">from {n(stopped.businesses30Days)} business{stopped.businesses30Days === 1 ? "" : "es"}</span></div>
      </div>

      {rules.length ? (
        <><div className="tbl-wrap wide-only" role="region" aria-label="Spam and blocked words" tabIndex={0}><table className="tbl"><thead><tr>
          <th>Word or phrase</th><th>Checked in</th><th>What happens</th><th>Note</th><th>Added</th><th><span className="sr-only">Actions</span></th></tr></thead><tbody>
          {rules.map((r) => <tr key={r.id}><td className="num">{r.pattern}</td><td className="small">{where(r)}</td>
            <td><span className={"st " + ACTION[r.action].tone}>{ACTION[r.action].label}</span></td><td className="small">{r.reason}</td>
            <td className="small num">{r.createdAt.toISOString().slice(0, 10)}</td>
            <td className="acts"><button type="button" className="btn ghost sm" onClick={() => setRemoving(r)} aria-label={`Remove ${r.pattern}`}>Remove</button></td></tr>)}
        </tbody></table></div>
        <section className="panel narrow-only" aria-label="Spam and blocked words"><div className="list">{rules.map((r) => (
          <div className="li" key={r.id}><span className="grow"><b className="small num">{r.pattern}</b>
            <small>{ACTION[r.action].label} · {where(r)}</small></span>
            <button type="button" className="btn ghost sm" onClick={() => setRemoving(r)} aria-label={`Remove ${r.pattern}`}>Remove</button></div>))}</div></section></>
      ) : <section className="panel empty"><h2 className="h2">No words on the list yet</h2>
        <span className="small">Add the words spammers use. A text that contains one is charged and never sent.</span>
        <button type="button" className="btn ghost" onClick={() => setAdding(true)}>Add a word</button></section>}
      <p className="small muted">Words match whole, whatever the case, and look-alike spellings count too: a rule for &quot;loan&quot; also catches &quot;L0AN&quot; and &quot;l.o.a.n&quot;. Changes reach the gateway within a minute. Businesses see a stopped text as undelivered because it matched a blocked word.</p>

      {adding && <AddDialog onClose={() => setAdding(false)} submit={(v) => runForm(run, addWordRule(v), () => setAdding(false))} />}
      {removing && <FormDialog eyebrow={ACTION[removing.action].label} title={`Remove "${removing.pattern}"?`} verb="Remove word" danger onClose={() => setRemoving(null)}
        onSubmit={() => runForm(run, removeWordRule({ id: removing.id }), () => setRemoving(null))}>
        <p className="small">Texts with this word will go out again from the next minute. Messages it already stopped stay undelivered and charged.</p>
      </FormDialog>}
    </>
  );
}

function AddDialog({ onClose, submit }: { onClose: () => void;
  submit: (v: { pattern: string; action: WordAction; appliesTo: "text" | "sender"; reason?: string }) => Promise<FormError> }) {
  const [pattern, setPattern] = useState("");
  const [action, setAction] = useState<WordAction>("spam");
  const [appliesTo, setAppliesTo] = useState<"text" | "sender">("text");
  const [reason, setReason] = useState("");
  const go = async (): Promise<FormError> => {
    const p = pattern.trim();
    if (p.length < 2) return { error: "Use at least 2 characters.", field: "pattern" };
    return submit({ pattern: p, action, appliesTo, ...(reason.trim() ? { reason: reason.trim() } : {}) });
  };
  return (
    <FormDialog eyebrow="Spam & blocked words" title="Add a word" verb="Add word" onClose={onClose} onSubmit={go}>
      <div className="field"><label htmlFor="w-p">Word or phrase</label>
        <input id="w-p" name="pattern" className="input" maxLength={100} value={pattern} onChange={(e) => setPattern(e.target.value)} autoFocus />
        <small className="muted">Write it plainly, like &quot;free bet&quot;. Look-alike spellings are caught for you.</small></div>
      <fieldset className="stack s4" style={{ border: 0, padding: 0, margin: 0 }}><legend className="flabel">What happens</legend>
        {(["spam", "block", "hold", "warn"] as const).map((a) => (
          <label key={a} className="check small"><input type="radio" name="action" value={a} checked={action === a} onChange={() => setAction(a)} /> <span><b>{ACTION[a].label}</b><br /><span className="muted">{ACTION[a].does}</span></span></label>))}
      </fieldset>
      <fieldset className="stack s4" style={{ border: 0, padding: 0, margin: 0 }}><legend className="flabel">Check it in</legend>
        <label className="check small"><input type="radio" name="appliesTo" value="text" checked={appliesTo === "text"} onChange={() => setAppliesTo("text")} /> The message text</label>
        <label className="check small"><input type="radio" name="appliesTo" value="sender" checked={appliesTo === "sender"} onChange={() => setAppliesTo("sender")} /> The sender name</label>
      </fieldset>
      <div className="field"><label htmlFor="w-r">Note for the team (optional)</label>
        <input id="w-r" name="reason" className="input" maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} /></div>
    </FormDialog>
  );
}
