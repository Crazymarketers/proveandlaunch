/**
 * Exports of research results (the print view behind "Export PDF"). Every export is audited, and carries the AI
 * simulation disclaimer: the full text is returned here so whatever renders the export can't leave it out.
 */
import "server-only";
import type { Actor } from "@/modules/identity/permissions";
import { audit } from "@/shared/security/audit";
import { disclaimerText } from "@/modules/disclaimer/text";
import * as R from "./repo";
import { tx, refuse, ok, type Result } from "./tx";

/** Audits an export and returns the full disclaimer the export must print. */
export function recordExport(actor: Actor, meta: { ip: string; userAgent: string }, experimentId: string, kind: "print"): Promise<Result<{ disclaimer: string }>> {
  return tx(actor, async (c) => {
    const e = (await R.get(c.q, c.tenantId, experimentId)) ?? refuse("That experiment doesn’t exist.");
    if (e.status !== "complete") refuse("Results can be exported once the run has finished.");
    await audit(c.q, { action: "research.results_exported", targetType: "research_experiment", targetId: e.id, ip: meta.ip, userAgent: meta.userAgent, metadata: { kind, modelType: e.modelType } });
    return ok({ disclaimer: disclaimerText("full") });
  }, "research.results.view");
}
