"use client";
/**
 * Persona detail drawer (client): one persona's first reaction, final position and reasons.
 */

import { useCallback } from "react";
import { useRouter } from "next/navigation";
import { Drawer } from "@/components/business/Drawer";
import { SimulatedLabel } from "@/components/research/Disclaimer";

type Persona = { personaId: string; summary: string; segment?: string; firstReaction: string; finalPosition: string; stanceLabel: string; initialLabel?: string;
  quote: string; objections: string[]; reasoning?: string; interview?: { question: string; answer: string }[] };

/** One persona's full reasoning and interview. Opened by the URL (?persona=…), so it can be linked and Back closes it. */
export function PersonaDrawer({ p, closeHref }: { p: Persona; closeHref: string }) {
  const router = useRouter();
  const close = useCallback(() => router.push(closeHref, { scroll: false }), [router, closeHref]);
  return (
    <Drawer open onClose={close} title={`Persona ${p.personaId}`}>
      <div className="stack">
        <div className="row"><SimulatedLabel kind="persona" />{p.segment && <span className="tag">{p.segment}</span>}</div>
        <p className="small" style={{ margin: 0 }}><b>{p.summary}</b></p>
        <dl className="kv">
          {p.initialLabel && <><dt>Started at</dt><dd>{p.initialLabel}</dd></>}
          <dt>Ended at</dt><dd>{p.stanceLabel}</dd>
          <dt>First reaction</dt><dd>{p.firstReaction}</dd>
          <dt>Final position</dt><dd>{p.finalPosition}</dd>
          {p.objections.length > 0 && <><dt>Objections</dt><dd>{p.objections.join("; ")}</dd></>}
        </dl>
        <h3 className="h3">Reasoning</h3>
        <p className="small" style={{ margin: 0, whiteSpace: "pre-line" }}>{p.reasoning ?? "This run didn’t record the full reasoning."}</p>
        <h3 className="h3">Interview</h3>
        {p.interview?.length ? (
          <dl className="stack s8" style={{ margin: 0 }}>
            {p.interview.map((x, i) => <div key={i}><dt className="small"><b>{x.question}</b></dt><dd className="small" style={{ margin: 0 }}>{x.answer}</dd></div>)}
          </dl>
        ) : <p className="small muted" style={{ margin: 0 }}>No interview was recorded for this persona.</p>}
        <div className="row"><button type="button" className="btn" onClick={close}>Close</button></div>
      </div>
    </Drawer>
  );
}
