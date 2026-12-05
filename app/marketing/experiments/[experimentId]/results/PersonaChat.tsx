"use client";
/**
 * Persona chat (client): ask the run's personas a question, see the credit cost first, then their answers.
 */

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { askPersonas } from "../actions";
import { SimulatedLabel } from "@/components/research/Disclaimer";

type ChatItem = { id: string; to: string; question: string; status: "pending" | "answered" | "failed"; answers: { personaId: string; answer: string }[] };

/**
 * Persona chat: ask one persona or the whole group a follow-up question. The cost is shown before sending and the
 * server refuses a question whose cost differs from the one shown. Answers arrive in the background.
 */
export function PersonaChat({ experimentId, personas, chats, canAsk, groupSize }: {
  experimentId: string; personas: { id: string; label: string }[]; chats: ChatItem[]; canAsk: boolean; groupSize: number;
}) {
  const router = useRouter();
  const [to, setTo] = useState("all");
  const [q, setQ] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const credits = to === "all" ? Math.min(groupSize, personas.length) : 1;
  const send = () => start(async () => {
    setErr(null);
    const r = await askPersonas(experimentId, { personaIds: to === "all" ? "all" : [to], question: q, acceptedCredits: credits });
    if (!r.ok) { setErr(r.error); return; }
    setQ("");
    router.refresh();
  });
  return (
    <section className="panel" aria-labelledby="chat-h">
      <div className="panel-h"><h2 className="h2" id="chat-h">Ask the personas</h2><SimulatedLabel kind="persona" /></div>
      <div className="pad stack">
        {chats.length === 0 && <span className="small muted">No follow-up questions yet. Ask one persona, or the whole group, why they reacted the way they did.</span>}
        {chats.map((c) => (
          <div key={c.id} className="stack s8" style={{ borderBottom: "1px solid var(--line)", paddingBottom: 12 }}>
            <span className="small"><b>You asked {c.to === "Everyone" ? "everyone" : `persona ${c.to}`}:</b> {c.question}</span>
            {c.status === "pending" && <span className="small muted" role="status">Waiting for answers…</span>}
            {c.status === "failed" && <span className="small" role="alert">We couldn’t get answers to this question. No credits were used for it.</span>}
            {c.answers.map((a) => <span key={a.personaId} className="small"><span className="tag">{a.personaId}</span> {a.answer}</span>)}
          </div>
        ))}
        {canAsk ? (
          <form className="stack" onSubmit={(e) => { e.preventDefault(); send(); }} noValidate>
            <div className="field"><label className="flabel" htmlFor="chat-to">Ask</label>
              <select id="chat-to" className="select" value={to} onChange={(e) => setTo(e.target.value)}>
                <option value="all">Everyone (up to {groupSize} personas)</option>
                {personas.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
              </select></div>
            <div className="field"><label className="flabel" htmlFor="chat-q">Your question</label>
              <textarea id="chat-q" className="textarea" rows={3} maxLength={500} value={q} onChange={(e) => setQ(e.target.value)} aria-describedby="chat-help" aria-invalid={!!err} />
              <span id="chat-help" className="tiny muted">{q.length} of 500 characters. Answers come from simulated personas, not real customers.</span></div>
            {err && <div className="notice alert" role="alert">{err}</div>}
            <div><button type="submit" className="btn" disabled={pending || !q.trim()}>Ask for {credits} credit{credits === 1 ? "" : "s"}</button></div>
          </form>
        ) : <span className="small muted">Your marketing lead or members can ask the personas questions.</span>}
      </div>
    </section>
  );
}
