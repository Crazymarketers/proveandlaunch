/**
 * Conversations (handoff screens 3.10 and 3.11): the business's call history with each call's lead, rep, length,
 * recording and transcript state. Calls come from the integrations module (row-level security keeps a salesperson to
 * their own calls; the owner sees the team's). Reading a transcript or playing a recording stays audited through
 * callTranscript / callRecording.
 */

import "server-only";
import type { Actor } from "@/modules/identity/permissions";
import { calling } from "@/modules/integrations";
import { Id, ok, run, type Ctx, type Result } from "./common";
import * as R from "./repo";
import { teamSellers } from "./workspace";

/** One call in the history. */
export type CallRowView = {
  id: string; leadId: string | null; name: string; company: string; rep: string; repId: string | null; mine: boolean; direction: "outbound" | "inbound";
  startedAt: Date; length: string; outcome: string; recording: "available" | "processing" | "failed" | "none" | "not_recorded" | "deleted"; transcript: boolean; consent: boolean;
};

const OUTCOME_TEXT: Record<string, string> = { connected: "Connected", no_answer: "No answer", busy: "Busy", failed: "Didn’t connect" };
/** "07:42" from seconds. */
export const clock = (s: number | null) => `${String(Math.floor((s ?? 0) / 60)).padStart(2, "0")}:${String((s ?? 0) % 60).padStart(2, "0")}`;

/** The call history: all the team's calls for the owner (or only their own with `mine`), a salesperson's own calls. */
export function conversations(actor: Actor, opts: { mine?: boolean; rep?: string | null } = {}): Promise<Result<CallRowView[]>> {
  return run(actor, "sales.workspace", async (c) => {
    // One rep's calls (the owner's "See their calls" from Team → person). Only for people who see the team; a rep's own
    // list is already theirs alone (row-level security), so `rep` can't widen it.
    const rep = c.seesTeam && opts.rep ? opts.rep : null;
    return ok(await toRows(c, (await calling.recentCalls(c.q, 200)).filter((x) => (!opts.mine || x.userId === c.userId) && (!rep || x.userId === rep))));
  });
}

type CallView = Awaited<ReturnType<typeof calling.recentCalls>>[number];
/** Adds the lead, company and rep to each call. */
async function toRows(c: Ctx, calls: CallView[]): Promise<CallRowView[]> {
  {
    if (!calls.length) return [];
    const leads = new Map((await R.leads(c.q, c.tenantId, c.seesTeam ? null : c.userId, 1000)).map((l) => [l.id, l]));
    const names = new Map((await teamSellers({ q: c.q, tenantId: c.tenantId, userId: c.userId, isOwner: c.isOwner, seesTeam: c.seesTeam })).map((s) => [s.id, s.name]));
    return calls.map((x) => {
      const l = x.leadId ? leads.get(x.leadId) : undefined;
      return {
        id: x.id, leadId: l?.id ?? null, name: l?.name ?? (x.peer ? `Unknown caller ${x.peer}` : "Unknown caller"), company: l?.company ?? "", repId: x.userId,
        rep: x.userId === c.userId ? "You" : (x.userId && names.get(x.userId)) || "—", mine: x.userId === c.userId, direction: x.direction, startedAt: x.startedAt, length: clock(x.durationSec),
        outcome: x.outcome ? OUTCOME_TEXT[x.outcome] ?? "Ended" : x.status === "answered" ? "Talking now" : "Calling…",
        recording: !x.recorded ? "not_recorded" : x.recording === "stored" || x.recording === "provider" ? "available" : x.recording === "pending" ? "processing" : x.recording === "failed" ? "failed" : x.recording === "deleted" ? "deleted" : "none",
        transcript: x.transcript, consent: x.consent,
      };
    });
  }
}

/** One call for the call screen, or null when it isn't this person's to see. */
export function conversation(actor: Actor, callId: string): Promise<Result<CallRowView | null>> {
  return run(actor, "sales.workspace", async (c) => {
    const id = Id("That call no longer exists.").safeParse(callId);
    if (!id.success) return ok(null);
    const v = await calling.callById(c.q, id.data);
    if (!v || (!c.seesTeam && v.userId !== c.userId)) return ok(null);
    return ok((await toRows(c, [v]))[0] ?? null);
  });
}

/** Whether the business can make calls now, whether it's the demo phone (nothing is dialled) and whether calls are recorded. No provider names. */
export function phoneSystem(actor: Actor): Promise<Result<{ ready: boolean; demo: boolean; recordCalls: boolean }>> {
  return run(actor, "sales.workspace", async (c) => {
    const n = await calling.activeNumber(c.q);
    return ok({ ready: !!n, demo: !!n && n.demo, recordCalls: (await calling.settings(c.q)).recordCalls });
  });
}
