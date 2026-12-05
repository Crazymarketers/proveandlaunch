import "server-only";
import { z } from "zod";
import { assertCan, type Actor } from "@/modules/identity/permissions";
import { predictionFor } from "@/modules/research";
import { withTenant } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import { publish } from "@/shared/events/outbox";
import { recalibrate } from "./calibrate";
import { MANUAL_DIMENSIONS, MANUAL_MODELS } from "./manual-store";

/**
 * Manual signals: what a marketing lead saw after launch, logged by hand for Reaction and Market
 * experiments when no integration reports it (the price buyers accepted, the market that took up the offer best).
 *
 * - Marketing lead and owner only (learning.record_signal), checked here on the server.
 * - The free-text observation stays in this business's table; the event and the audit entry carry only ids, the
 *   dimension, a metric name, a number and a date.
 * - Append-only: a correction is a newer entry. The latest entry per dimension is the "actual" used for calibration.
 */
export { MANUAL_MODELS, MANUAL_DIMENSIONS, MANUAL_DIMENSION_LABEL, type ManualDimension, type ManualEntry } from "./manual-store";

/** The caller's IP and user agent, for the audit log. */
export type Meta = { ip: string; userAgent: string };
/** What the manual-signal command returns. */
export type Result<T> = { ok: true; message: string; data: T } | { ok: false; error: string; field?: string };

const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g;
const clean = (s: string) => s.replace(CONTROL, "").trim();
const text = (min: number, max: number, what: string) =>
  z.string({ message: `${what} is needed` }).transform(clean).pipe(z.string().min(min, `${what} needs at least ${min} characters`).max(max, `${what} can be up to ${max} characters`));
const today = () => new Date().toISOString().slice(0, 10);

/** Validates a manual signal: experiment, dimension, what happened and an optional metric. */
export const ManualSignalSchema = z.object({
  experimentId: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "Pick an experiment"),
  dimension: z.enum(MANUAL_DIMENSIONS, { message: "Choose what you observed: price accepted or best market" }),
  actual: text(1, 120, "What actually happened"),
  observation: text(10, 1000, "Your observation"),
  metric: z.preprocess((v) => (v === "" || v === null ? undefined : v), text(1, 60, "The measure").optional()),
  value: z.preprocess((v) => (v === "" || v === null ? undefined : typeof v === "string" ? Number(v) : v),
    z.number({ message: "The number must be a number" }).finite("The number must be a number").gt(-1e12).lt(1e12).optional()),
  observedAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-11-30")
    .refine((d) => !Number.isNaN(Date.parse(d + "T00:00:00Z")), "Use a real date")
    .refine((d) => d <= today(), "The date can't be in the future")
    .refine((d) => d >= "2020-01-01", "The date is too far back"),
}).strict();

/** Entries per business per hour: plenty for a person, a ceiling for a script. */
export const HOURLY_LIMIT = 30;
const NOT_FOUND = "That experiment doesn’t exist.";
const WRONG_MODEL = "Manual signals are for Reaction and Market experiments. Sales and ad results feed the others automatically.";

/** Logs one observation, audits it and tells the learning loop, all in one transaction; then recalibrates the experiment. */
export async function recordManualSignal(actor: Actor, meta: Meta, input: z.input<typeof ManualSignalSchema>): Promise<Result<{ id: string }>> {
  assertCan(actor, "learning.record_signal", { tenantId: actor.tenantId });
  const parsed = ManualSignalSchema.safeParse(input);
  if (!parsed.success) {
    const i = parsed.error.issues[0];
    const msg = i?.code === "unrecognized_keys" ? "Some of those details aren’t recognised. Reload the page and try again." : i?.message ?? "Check the details and try again.";
    return { ok: false, error: msg, field: i?.path.join(".") || undefined };
  }
  const v = parsed.data;
  const tenantId = actor.tenantId!;
  return withTenant({ tenantId, userId: actor.userId, role: actor.role as "owner" }, async (q): Promise<Result<{ id: string }>> => {
    const p = await predictionFor(q, v.experimentId);
    if (!p) return { ok: false, error: NOT_FOUND, field: "experimentId" };
    if (!(MANUAL_MODELS as readonly string[]).includes(p.modelType)) return { ok: false, error: WRONG_MODEL, field: "experimentId" };
    const recent = (await q.query<{ n: number }>("select count(*)::int n from learning.manual_signals where tenant_id = $1 and created_at > now() - interval '1 hour'", [tenantId])).rows[0].n;
    if (recent >= HOURLY_LIMIT) return { ok: false, error: `That’s ${HOURLY_LIMIT} results in the last hour. Try again later.` };
    const id = (await q.query<{ id: string }>(`insert into learning.manual_signals(tenant_id, experiment_id, dimension, actual, observation, metric, value, observed_at, recorded_by)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id`, [tenantId, v.experimentId, v.dimension, v.actual, v.observation, v.metric ?? null, v.value ?? null, v.observedAt, actor.userId])).rows[0].id;
    await audit(q, { action: "learning.manual_signal_recorded", targetType: "learning_manual_signal", targetId: id, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { experimentId: v.experimentId, dimension: v.dimension } });
    await publish(q, { type: "learning.manual_signal_recorded", payload: {
      experimentId: v.experimentId, dimension: v.dimension, ...(v.metric ? { metric: v.metric } : {}), ...(v.value !== undefined ? { value: v.value } : {}), observedAt: v.observedAt } });
    // Learning may not know this experiment yet if nothing else has reached it; it does once research.experiment_completed is applied.
    const known = (await q.query("select 1 from learning.experiments where tenant_id = $1 and experiment_id = $2", [tenantId, v.experimentId])).rowCount;
    if (!known) await q.query("insert into learning.experiments(tenant_id, experiment_id, model_type) values ($1,$2,$3) on conflict do nothing", [tenantId, v.experimentId, p.modelType]);
    await recalibrate(q, tenantId, v.experimentId);
    return { ok: true, message: "Saved. Learning has been updated.", data: { id } };
  });
}
