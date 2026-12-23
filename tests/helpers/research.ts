import * as Research from "@/products/prove/research";
import type { Actor } from "@/platform/identity/permissions";

type Meta = { ip: string; userAgent: string };
const ok = <T>(r: { ok: true; data: T } | { ok: false; error: string }): T => { if (!r.ok) throw new Error(r.error); return r.data; };

/**
 * Takes a draft experiment through the shared research layer the way a marketing lead would: prepare (evidence and
 * personas), approve the focus group, accept the estimate, run, and drain the background jobs until it finishes.
 * A marketing member can't approve a focus group, so pass the lead or owner as `approver` for a member's run.
 * Only this business's jobs are claimed, because other test files share the same job queue.
 */
export async function runToComplete(actor: Actor, meta: Meta, id: string, clock: { t: number }, approver: Actor = actor) {
  Research.setJobTenantsForTests([actor.tenantId!]);
  try {
    ok(await Research.prepare(actor, meta, id));
    await Research.runResearchJobs(5);
    ok(await Research.approveFocusGroup(approver, meta, id));
    const acceptedEstimateId = ok(await Research.estimateCost(actor, id)).estimateId;
    ok(await Research.run(actor, meta, id, { acceptedEstimateId }));
    for (let i = 0; i < 10; i++) {
      const r = await Research.runResearchJobs(20);
      if (!r.done && !r.failed) break;
      clock.t += 60_000;
    }
  } finally {
    Research.setJobTenantsForTests(null);
  }
}
