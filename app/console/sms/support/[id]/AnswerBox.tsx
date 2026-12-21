/**
 * Our answer in a support conversation (client; BetaSMS spec phase 4b). The server checks platform.sms.manage, writes
 * the message as the platform and audits it; the business gets a notice. "Answer and close" for a sorted one.
 */
"use client";
import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import { answerSupport } from "../../actions";

/** The answer form: Send answer (primary) or Answer and close. */
export function AnswerBox({ id }: { id: string }) {
  const { run, pending } = useRun();
  const [body, setBody] = useState("");
  const [error, setError] = useState("");
  async function send(close: boolean) {
    const err = await run(answerSupport({ id, body, close }), { onOk: () => setBody("") });
    setError(err ?? "");
  }
  return (
    <section className="panel" aria-labelledby="ab-h"><div className="panel-h"><h2 className="h2" id="ab-h">Answer</h2></div>
      <form onSubmit={(e) => { e.preventDefault(); void send(false); }} className="stack s16 pad">
        <div className="field"><label htmlFor="ab-b">Your answer</label>
          <textarea id="ab-b" className="input" rows={5} maxLength={4000} value={body} onChange={(e) => { setBody(e.target.value); setError(""); }}
            aria-invalid={!!error} aria-describedby={error ? "ab-e" : undefined} required />
          <small className="muted">The business sees this as “Support”. Never ask for a password or card details.</small>
          {error && <small id="ab-e" className="err-t" role="alert">{error}</small>}</div>
        <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
          <button type="submit" className="btn lime" disabled={pending || !body.trim()}>Send answer</button>
          <button type="button" className="btn ghost" disabled={pending || !body.trim()} onClick={() => void send(true)}>Answer and close</button>
        </div>
      </form>
    </section>
  );
}
