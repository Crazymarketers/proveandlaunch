/**
 * Console commands for background work: resend deliveries, retry failed jobs, pause and resume queues.
 * Split out of commands.ts (review 2026-12-20, finding F-102) so one feature's fix can't disturb the others; every
 * command still checks its permission on the server, runs in one platform transaction and audits in that transaction
 * (./common.ts).
 */
import "server-only";
import { z } from "zod";
import { type Actor } from "@/platform/identity";
import { type Meta, Reason, log, ok, refuse, run } from "./common";

// ---------- Background work ----------

/** Re-sends failed webhook deliveries (one, or all failed ones) so a business's systems catch up after an outage. */
export function resendDeliveries(actor: Actor, meta: Meta, input: { id?: string }) {
  return run(actor, "integrations.manage", async (q) => {
    const id = z.string().max(80).optional().parse(input.id);
    const rows = (await q.query("update platform.webhook_deliveries set status = 'delivered', attempts = attempts + 1 where status = 'failed' and ($1::text is null or id = $1) returning id, event, target, tenant_id", [id ?? null])).rows;
    if (!rows.length) return ok("Nothing is waiting to be sent");
    if (id) await log(q, meta, { action: "delivery.resent", tenantId: rows[0].tenant_id, reason: rows[0].event, field: "Delivery", before: "Failed", after: "Delivered" });
    else await log(q, meta, { action: "deliveries.resent", reason: `${rows.length} failed deliveries` });
    return ok(id ? "Delivered" : `${rows.length} delivered`);
  });
}

/** Puts failed background jobs (one, or all) back in the queue for another try, after the cause is fixed. */
export function retryJobs(actor: Actor, meta: Meta, input: { id?: string }) {
  return run(actor, "integrations.manage", async (q) => {
    const id = z.string().max(80).optional().parse(input.id);
    const rows = (await q.query("update platform.failed_jobs set status = 'retrying', attempts = attempts + 1 where status = 'failed' and ($1::text is null or id = $1) returning id, tenant_id", [id ?? null])).rows;
    if (!rows.length) return ok("Nothing is waiting to retry");
    if (id) await log(q, meta, { action: "job.retried", tenantId: rows[0].tenant_id, reason: id, field: "Job", before: "Failed", after: "Retrying" });
    else await log(q, meta, { action: "jobs.retried", reason: `${rows.length} failed jobs` });
    return ok(id ? `${id} retrying` : `${rows.length} jobs retrying`);
  });
}

/** Pauses or resumes one background queue. Pausing needs a reason; work waits in the queue rather than being lost. */
export function setQueuePaused(actor: Actor, meta: Meta, input: { key: string; paused: boolean; reason?: string }) {
  return run(actor, "integrations.manage", async (q) => {
    const p = z.object({ key: z.string().max(40), paused: z.boolean(), reason: z.string().max(500).optional() }).parse(input);
    if (p.paused) Reason.parse(p.reason ?? "");
    const qu = (await q.query("select * from platform.queues where key = $1", [p.key])).rows[0] ?? refuse("That queue doesn’t exist any more.");
    await q.query("update platform.queues set paused = $2 where key = $1", [p.key, p.paused]);
    await log(q, meta, { action: p.paused ? "queue.paused" : "queue.resumed", reason: p.reason || "Back to normal", field: qu.name,
      before: p.paused ? "Running" : "Paused", after: p.paused ? "Paused" : "Running", label: `${qu.name} ${p.paused ? "paused" : "resumed"}` });
    return ok(`${qu.name} ${p.paused ? "paused" : "resumed"}`);
  });
}
