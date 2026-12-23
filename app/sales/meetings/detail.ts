/**
 * Server helper for the Meetings pages (3.12 and 3.13): the prep for one meeting, read through the sales and ai modules
 * (no SQL here). The AI brief is the lead's call brief when one exists; nothing is invented when it doesn't.
 */

import "server-only";
import * as S from "@/products/launch/sales";
import * as AI from "@/platform/ai";
import type { Actor } from "@/platform/identity/permissions";
import { ago } from "@/shared/format";

/** One meeting, ready for the screens. */
export type MeetingSel = {
  id: string; leadId: string; lead: string; title2: string; company: string; title: string; when: string; length: number; owner: string; joinUrl: string | null;
  response: string; demo: boolean; started: boolean; outcome: string | null; needs: string | null; remindedAt: string | null; smsConsent: boolean;
  why: string | null; lastTouch: string | null; attending: string[];
  brief: { research: string[]; agenda: string[]; questions: string[]; next: string } | null; objections: { q: string; a: string }[];
};

/** Builds the prep for one meeting. */
export async function meetingSel(actor: Actor, m: S.BoardMeeting): Promise<MeetingSel> {
  const [d, ai, pb] = await Promise.all([S.leadDetail(actor, m.leadId).catch(() => null), AI.assistantFor(actor, m.leadId).catch(() => null), S.playbookPanel(actor, { leadId: m.leadId }).catch(() => null)]);
  const det = d?.ok ? d.data : null;
  const b = ai?.ok && ai.data?.brief && ai.data.brief.status !== "rejected" ? (ai.data.brief.content as AI.Brief) : null;
  const acts = det?.activity ?? [];
  const reply = acts.find((a) => !a.userId && a.notes.startsWith("Replied"));
  const last = acts.find((a) => a.kind !== "meeting" && a.kind !== "stage");
  return {
    id: m.id, leadId: m.leadId, lead: m.lead, title2: m.title2, company: m.company, title: m.title, when: m.when, length: Math.round((+m.endsAt - +m.startsAt) / 60000), owner: m.owner,
    joinUrl: m.joinUrl, response: S.RESPONSE_LABEL[m.response], demo: m.demo, started: +m.startsAt <= Date.now(), outcome: m.outcome ? S.MEETING_OUTCOME_LABEL[m.outcome] : null, needs: m.needs,
    remindedAt: m.remindedAt ? ago(m.remindedAt) : null, smsConsent: false,
    why: reply ? reply.notes.replace(/^Replied:?\s*/, "") : det?.company?.signals?.[0]?.text ?? null,
    lastTouch: last ? `${S.KIND_LABEL[last.kind] ?? last.kind} · ${ago(last.at)} · ${last.notes || (last.outcome ? S.OUTCOME_LABEL[last.outcome] : "logged")}` : null,
    attending: [`${m.lead}${m.title2 ? ` · ${m.title2}` : ""}`],
    brief: b && { research: b.research.map((p) => p.text), agenda: b.talkingPoints.map((p) => p.text), questions: b.questions, next: b.nextAction.text },
    objections: pb?.ok ? pb.data.flatMap((p) => p.objections).slice(0, 4).map((o) => ({ q: o.objection, a: o.answer })) : [],
  };
}
