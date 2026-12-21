/**
 * Writing back in a support conversation, and closing it (client; BetaSMS spec phase 4b). The server checks sms.send,
 * that the person can see the conversation, that it isn't closed, and the hourly limit.
 */
"use client";
import { useState } from "react";
import { useRun } from "@/components/console/useRun";
import { closeSupport, replySupport } from "../../actions";

/** The reply form (primary action: Send) and Close. */
export function ReplyBox({ id }: { id: string }) {
  const { run, fire, pending } = useRun();
  const [body, setBody] = useState("");
  const [error, setError] = useState("");
  async function send(e: React.FormEvent) {
    e.preventDefault();
    const err = await run(replySupport({ id, body }), { onOk: () => setBody("") });
    setError(err ?? "");
  }
  return (
    <section className="panel" aria-labelledby="rb-h"><div className="panel-h"><h2 className="h2" id="rb-h">Write back</h2></div>
      <form onSubmit={send} className="stack s16 pad">
        <div className="field"><label htmlFor="rb-b">Your message</label>
          <textarea id="rb-b" className="input" rows={4} maxLength={4000} value={body} onChange={(e) => { setBody(e.target.value); setError(""); }}
            aria-invalid={!!error} aria-describedby={error ? "rb-e" : undefined} required />
          {error && <small id="rb-e" className="err-t" role="alert">{error}</small>}</div>
        <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
          <button type="submit" className="btn lime" disabled={pending || !body.trim()}>Send message</button>
          <button type="button" className="btn ghost" disabled={pending} onClick={() => fire(closeSupport({ id }))}>Close as sorted</button>
        </div>
      </form>
    </section>
  );
}
