/**
 * Ads. The winning option of an experiment becomes a campaign draft linked to that experiment. All copy goes through the
 * marketing approvals inbox: this module publishes ad.draft_created, the approvals module decides and publishes
 * marketing.approval_decided, and this module applies the decision (with any edited copy). Direct publishing waits for the
 * Meta and Google connection; meanwhile approved ads are launched on the business's own account and their real results
 * reported through launches.ts, which publishes ad.results_reported for learning.
 */
import "server-only";
import { z } from "zod";
import { assertCan, type Actor } from "@/modules/identity/permissions";
import { assertWritable, ReadOnlyAccount } from "@/modules/billing/standing";
import { resultForTenant } from "@/modules/research";
import { registerApprovalSource } from "@/modules/marketing";
import { withTenant } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { audit } from "@/shared/security/audit";
import { publish } from "@/shared/events/outbox";
import { registerConsumer } from "@/shared/events/consume";
import type { DeliveredEvent } from "@/shared/events/contracts";

/**
 * What every ads command returns: a message on success, or an error the screen can show (and the field it belongs
 * to).
 */
export type Result<T = undefined> = { ok: true; message: string; data: T } | { ok: false; error: string; field?: string };
/** The caller's IP and user agent, for the audit log. */
export type Meta = { ip: string; userAgent: string };
/** Consumer name for applying Marketing approval decisions to drafts. */
export const APPROVALS_CONSUMER = "ads.approvals";
/** Shown when someone tries to publish: the ads connection isn't built yet, so nothing leaves the platform. */
export const PUBLISH_OFF = "Publishing to Meta and Google comes with the ads connection, which isn’t set up yet. Nothing was published.";

class Refusal extends Error { constructor(msg: string, public field?: string) { super(msg); } }
const refuse = (msg: string, field?: string): never => { throw new Refusal(msg, field); };
const ok = <T>(data: T, message = "Done"): Result<T> => ({ ok: true, message, data });
type Ctx = { q: Queryable; tenantId: string; userId: string; role: Actor["role"] };

async function tx<T>(actor: Actor, fn: (c: Ctx) => Promise<Result<T>>): Promise<Result<T>> {
  // Ads are marketing work: research roles (who share the research workspace) never reach them.
  assertCan(actor, "marketing.workspace", { tenantId: actor.tenantId });
  try {
    return await withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "owner" }, (q) => fn({ q, tenantId: actor.tenantId!, userId: actor.userId, role: actor.role }));
  } catch (e) {
    if (e instanceof Refusal) return e.field ? { ok: false, error: e.message, field: e.field } : { ok: false, error: e.message };
    if (e instanceof z.ZodError) return { ok: false, error: e.issues[0]?.message ?? "Check the details and try again." };
    if (e instanceof ReadOnlyAccount) return { ok: false, error: e.message };
    throw e;
  }
}

const Copy = z.object({
  headline: z.string().trim().min(1, "The headline can’t be empty.").max(120, "Keep the headline under 120 characters."),
  body: z.string().trim().min(1, "The ad text can’t be empty.").max(1000, "Keep the ad text under 1,000 characters."),
});
const CreateInput = z.object({ experimentId: z.string().uuid("That experiment doesn’t exist."), optionLabel: z.string().trim().min(1).max(300) }).strict();

/** Makes a campaign draft from one of the experiment's tested options. It waits for approval in the marketing inbox. */
export function createDraftFromExperiment(actor: Actor, meta: Meta, input: z.input<typeof CreateInput>): Promise<Result<{ draftId: string }>> {
  return tx(actor, async (c) => {
    const i = CreateInput.parse(input);
    await assertWritable(c.q, c.tenantId, c.role === "owner" ? "owner" : "team");
    const r = await resultForTenant(c.q, i.experimentId);
    if (!r) return refuse("That experiment doesn’t exist or hasn’t finished.");
    const option = r!.scores.find((s) => s.kind === "option" && s.label === i.optionLabel);
    if (!option) return refuse("Pick one of the options this experiment tested.", "optionLabel");
    const headline = option.label.slice(0, 120);
    const body = (r!.recommendations[0]?.change ?? r!.verdict).slice(0, 1000);
    const draftId = (await c.q.query<{ id: string }>(`insert into ads.campaign_drafts(tenant_id, experiment_id, option_label, headline, body, created_by)
      values ($1,$2,$3,$4,$5,$6) returning id`, [c.tenantId, i.experimentId, option.label, headline, body, c.userId])).rows[0].id;
    await publish(c.q, { type: "ad.draft_created", payload: { draftId, experimentId: i.experimentId, optionLabel: option.label, submittedBy: c.userId } });
    await audit(c.q, { action: "ad.draft_created", targetType: "ad_draft", targetId: draftId, ip: meta.ip, userAgent: meta.userAgent, metadata: { score: option.score } });
    return ok({ draftId }, "Ad draft saved and sent for approval. Once it’s approved, launch it from Ads.");
  });
}

/** A campaign draft from an experiment's winning option, with its approval state. Never publishable yet. */
export type AdDraft = { id: string; experimentId: string; optionLabel: string; headline: string; body: string; status: "awaiting_approval" | "approved" | "rejected";
  note: string | null; createdAt: Date; canPublish: false };
/** The business's campaign drafts, newest first (marketing workspace permission). */
export function drafts(actor: Actor): Promise<Result<AdDraft[]>> {
  return tx(actor, async (c) => ok((await c.q.query<{ id: string; experiment_id: string; option_label: string; headline: string; body: string; status: AdDraft["status"]; decision_note: string | null; created_at: Date }>(
    "select id, experiment_id, option_label, headline, body, status, decision_note, created_at from ads.campaign_drafts where tenant_id = $1 order by created_at desc limit 200", [c.tenantId])).rows
    .map((r) => ({ id: r.id, experimentId: r.experiment_id, optionLabel: r.option_label, headline: r.headline, body: r.body, status: r.status, note: r.decision_note, createdAt: r.created_at, canPublish: false as const }))));
}

/** For the marketing approvals inbox, inside its own transaction (RLS decides): the copy being approved. */
export async function draftForApproval(q: Queryable, draftId: string): Promise<{ draftId: string; experimentId: string; optionLabel: string; headline: string; body: string } | null> {
  if (!/^[0-9a-f-]{36}$/i.test(draftId)) return null;
  const r = (await q.query<{ id: string; experiment_id: string; option_label: string; headline: string; body: string }>(
    "select id, experiment_id, option_label, headline, body from ads.campaign_drafts where id = $1 and tenant_id = app.current_tenant()", [draftId])).rows[0];
  return r ? { draftId: r.id, experimentId: r.experiment_id, optionLabel: r.option_label, headline: r.headline, body: r.body } : null;
}

/** Publishing waits for the Meta and Google connection. */
export function publishDraft(actor: Actor, _meta: Meta, draftId: string): Promise<Result<undefined>> {
  return tx(actor, async (c) => {
    if (!(await draftForApproval(c.q, draftId))) refuse("That ad draft no longer exists.");
    return refuse(PUBLISH_OFF);
  });
}

async function applyDecision(q: Queryable, e: DeliveredEvent<"marketing.approval_decided">): Promise<void> {
  const p = e.payload;
  if (p.sourceRef?.module !== "ads" || p.kind !== "ad_copy") return;
  const fresh = await q.query("insert into ads.receipts(tenant_id, event_id) values ($1,$2) on conflict do nothing", [e.tenantId, e.id]);
  if (!fresh.rowCount) return;
  const d = await draftForApproval(q, p.sourceRef.id);
  if (!d) return;
  const edited = p.decision === "edited_approved" && p.editedPayload ? Copy.safeParse({ headline: p.editedPayload.headline ?? d.headline, body: p.editedPayload.body ?? d.body }) : null;
  const copy = edited?.success ? edited.data : { headline: d.headline, body: d.body };
  const status = p.decision === "rejected" ? "rejected" : "approved";
  await q.query(`update ads.campaign_drafts set status = $3, headline = $4, body = $5, decision_note = $6, decided_at = now(), updated_at = now()
    where tenant_id = $1 and id = $2`, [e.tenantId, d.draftId, status, copy.headline, copy.body, p.note ? String(p.note).slice(0, 500) : null]);
  if (status === "approved") await publish(q, { type: "ad.copy_approved", payload: { draftId: d.draftId, experimentId: d.experimentId } });
}

export { launchDraft, stopLaunch, reportResults, reportPasted, launches, isSafeLandingUrl, trackedUrl, campaignSlug, parseMoney, CHANNELS, CHANNEL_LABEL, MAX_PASTE_ROWS,
  CATEGORIES, CATEGORY_LABEL, CATEGORY_NOTE, MAX_COUNTRIES } from "./launches";
/** Ad launch and result types, re-exported for screens. */
export type { Launch, ResultRow, ResultInput, Channel, Category, LaunchFields } from "./launches";

registerConsumer({ name: APPROVALS_CONSUMER, types: ["marketing.approval_decided"], handle: (q, e) => applyDecision(q, e as DeliveredEvent<"marketing.approval_decided">) });

// The approvals inbox reads the current copy of a draft from here (marketing never reads ads tables).
registerApprovalSource("ads", { load: async (q, id) => { const d = await draftForApproval(q, id); return d ? { headline: d.headline, body: d.body } : null; } });
