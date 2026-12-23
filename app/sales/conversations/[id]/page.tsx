/**
 * Page `/sales/conversations/[id]`. Permission checked on the server: `sales.workspace` (via salesPage), then the call
 * must be the person's own (the owner: anyone's on the team). Opening it reads the transcript, which is audited.
 */

import type { Metadata } from "next";
import { notFound } from "next/navigation";
import * as S from "@/products/launch/sales";
import * as AI from "@/platform/ai";
import { requestMeta } from "@/shared/security/request-context";
import { data, salesPage } from "../../page-guard";
import { CallDetail } from "./CallDetail";

export const metadata: Metadata = { title: "Call detail" };
const when = (d: Date) => new Intl.DateTimeFormat("en-US", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(d);

/** Design: Conversations → Call (3.11). Recording, transcript and the AI summary to approve. */
export default async function Call({ params }: { params: Promise<{ id: string }> }) {
  const actor = (await salesPage())!;
  const { id } = await params;
  const c = data(await S.conversation(actor, id));
  if (!c) notFound();
  const [t, sums, list] = await Promise.all([
    c.transcript ? S.callTranscript(actor, await requestMeta(), { callId: c.id }) : Promise.resolve(null),
    AI.callSummariesFor(actor, [c.id]), S.conversations(actor),
  ]);
  const lines = (t?.ok ? t.data.text : "").split("\n").map((l) => l.trim()).filter(Boolean).map((l) => {
    const m = /^([^:]{1,40}):\s*(.*)$/.exec(l);
    return m ? { who: m[1], text: m[2] } : { who: "", text: l };
  });
  const s = data(sums)[0] ?? null;
  return (
    <CallDetail
      call={{ id: c.id, leadId: c.leadId, name: c.name, company: c.company, rep: c.rep, when: when(c.startedAt), length: c.length, outcome: c.outcome, consent: c.consent,
        recording: c.recording, transcriptError: c.transcript && !t?.ok ? (t && !t.ok ? t.error : "We couldn’t load the transcript.") : null }}
      lines={lines}
      summary={s && { id: s.id, status: s.status, summary: s.summary, outcome: s.outcome, nextStep: s.nextStep }}
      others={data(list).slice(0, 50).map((x) => ({ id: x.id, label: `${x.name} · ${when(x.startedAt)}` }))}
    />
  );
}
