/**
 * The business's own answers to HELP and STOP on the SMS inbox (client; migration 0109, IND-024). Shown only to the
 * owner and marketing leads; the server checks `sms.manage` and the one-text limit again, this only collects the words.
 * The answers go automatically where people can text back and the country expects them; empty means our standard one.
 */
"use client";
import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import { FormDialog, runForm, type FormError } from "@/components/console/FormDialog";
import { smsParts } from "@/products/messaging/messaging/parts";
import type { AutoReplies } from "@/products/messaging/messaging/auto-replies";
import { setAutoReplies } from "../actions";

/** The panel with both answers and the dialog that changes them. [defaults] are the standard words. */
export function AutoRepliesPanel({ a, defaults }: { a: AutoReplies; defaults: { help: string; stop: string } }) {
  const { run } = useRun();
  const [editing, setEditing] = useState(false);
  return (
    <section className="panel" aria-labelledby="ar-h"><div className="panel-h"><h2 className="h2" id="ar-h">Answers to HELP and STOP</h2>
      <button type="button" className="btn ghost sm" onClick={() => setEditing(true)}>Change answers</button></div>
      <div className="list">
        <div className="li"><span className="grow"><b className="small">When someone texts HELP</b>
          <small>{a.helpText ?? <>Standard answer: “{defaults.help}” Add your business name and how to reach you.</>}</small></span></div>
        <div className="li"><span className="grow"><b className="small">When someone texts STOP</b>
          <small>{a.stopText ?? <>Standard answer: “{defaults.stop}”</>}</small></span></div>
      </div>
      <div style={{ padding: "0 16px 16px" }}><small className="muted">Sent once a day at most to each person, only to replies to your short codes and phone numbers, in countries where networks expect an answer. Free.</small></div>
      {editing && <AutoRepliesDialog a={a} onClose={() => setEditing(false)}
        submit={(v) => runForm(run, setAutoReplies(v), () => setEditing(false))} />}
    </section>
  );
}

/** How many characters are left in one text, counting emoji and non-Latin letters as the network does. */
function left(text: string): string {
  const t = text.trim();
  if (!t) return "Empty: we send the standard answer.";
  const { parts, encoding } = smsParts(t);
  const max = encoding === "gsm7" ? 160 : 70;
  return parts > 1 || t.length > 160 ? "Too long for one text." : `${max - t.length} characters left in one text.`;
}

function AutoRepliesDialog({ a, onClose, submit }: { a: AutoReplies; onClose: () => void; submit: (v: { helpText: string; stopText: string }) => Promise<FormError> }) {
  const [help, setHelp] = useState(a.helpText ?? "");
  const [stop, setStop] = useState(a.stopText ?? "");
  return (
    <FormDialog eyebrow="Inbox" title="Answers to HELP and STOP" verb="Save answers" onClose={onClose} onSubmit={() => submit({ helpText: help, stopText: stop })}>
      <div className="field"><label htmlFor="ar-help">Answer to HELP</label>
        <textarea id="ar-help" name="helpText" className="input" rows={3} maxLength={160} value={help} onChange={(e) => setHelp(e.target.value)} />
        <small className="muted">Say who you are and how to reach you. {left(help)}</small></div>
      <div className="field"><label htmlFor="ar-stop">Answer to STOP</label>
        <textarea id="ar-stop" name="stopText" className="input" rows={2} maxLength={160} value={stop} onChange={(e) => setStop(e.target.value)} />
        <small className="muted">Confirm they won’t get more texts. {left(stop)}</small></div>
    </FormDialog>
  );
}
