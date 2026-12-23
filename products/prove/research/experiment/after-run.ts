/**
 * After a run: the result checked against the protocol and its citations, stored, and the unused credits returned.
 * Split out of the research module's index.ts (review 2026-12-20, finding F-102) so a fix to one stage of an
 * experiment can't disturb the others. Other modules still reach it only through products/prove/research/index.ts.
 */
import "server-only";
import { type Actor } from "@/platform/identity";
import type { Queryable } from "@/shared/db/client";
import * as R from "../repo";
import * as L from "../layer-repo";
import { MODEL_LABELS, STATUS_LABELS, type ModelType, type ResearchResult } from "../types";
import { tx, refuse, ok, type Result } from "../tx";
import { mustGet } from "./common";

// ---------- After the run ----------

/** What happened in each protocol stage, by speaker. */
export type TranscriptView = { stages: { stage: string; label: string; entries: { speaker: string; round?: number; text: string; cites: string[] }[] }[] };

/** What happened in each protocol stage. Speakers are shown by persona label; the critic and moderator by role. */
export function transcriptFor(actor: Actor, experimentId: string): Promise<Result<TranscriptView>> {
  return tx(actor, async (c) => {
    const e = await mustGet(c, experimentId);
    const t = await L.transcriptFor(c.q, c.tenantId, e.id);
    if (!t) refuse("This experiment hasn’t finished yet, so there is no transcript.");
    const names = new Map(((await L.focusGroup(c.q, c.tenantId, e.id))?.snapshot?.personas ?? []).map((p) => [p.key, p.label]));
    const who = (s: string) => (s === "critic" ? "Critic" : s === "moderator" ? "Moderator" : names.get(s) ?? s);
    return ok({ stages: t!.stages.map((st) => ({ stage: st.stage, label: STATUS_LABELS[st.stage], entries: st.entries.map((x) => ({ speaker: who(x.speaker), round: x.round, text: x.text, cites: x.cites })) })) });
  });
}

/** Where this experiment agrees or conflicts with another model in the same study. */
export type ValidationView = L.ValidationRow & { otherModelName: string };
/** Where this experiment's findings agree or conflict with other models in the same study. Conflicts first. */
export function validationsFor(actor: Actor, experimentId: string): Promise<Result<ValidationView[]>> {
  return tx(actor, async (c) => {
    await mustGet(c, experimentId);
    return ok((await L.validationsFor(c.q, c.tenantId, experimentId)).map((v) => ({ ...v, otherModelName: MODEL_LABELS[v.otherModelType as ModelType]?.name ?? "Another model" })));
  });
}

/**
 * For other modules (the sales hand-off): the buyer profile of a complete experiment, read inside the caller's own
 * business transaction, so row-level security decides. Null when it isn't there or isn't finished.
 */
export async function buyerProfileFor(q: Queryable, experimentId: string): Promise<ResearchResult["buyerProfile"] | null> {
  if (!R.isId(experimentId)) return null;
  const r = await q.query<{ p: ResearchResult["buyerProfile"] | null }>(
    "select result->'buyerProfile' p from research.experiments where id = $1 and tenant_id = app.current_tenant() and status = 'complete'", [experimentId]);
  return r.rows[0]?.p ?? null;
}
