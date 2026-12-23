/**
 * Console command that exports the audit log, with a reason that is itself audited.
 * Split out of commands.ts (review 2026-12-20, finding F-102) so one feature's fix can't disturb the others; every
 * command still checks its permission on the server, runs in one platform transaction and audits in that transaction
 * (./common.ts).
 */
import "server-only";
import { z } from "zod";
import { type Actor } from "@/platform/identity";
import { auditQuery } from "../console";
import type { AuditFilter } from "../audit-filter";
import { type Meta, Reason, log, ok, refuse, run } from "./common";

// ---------- Audit export ----------

/** CSV with formula-injection guarding (cells starting = + - @ are prefixed with '). The export itself is audited. */
const AuditFilterSchema = z.object({
  q: z.string().max(200).optional(), kind: z.enum(["All", "Staff", "Business", "System"]).optional(), tenantId: z.string().uuid().nullable().optional(),
  period: z.enum(["All time", "Today", "Last 7 days", "Custom"]).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  tz: z.number().int().min(-840).max(840).optional(),
});
/** Builds the CSV from rows read here, never from rows the browser sends, so the export and its audit entry are truthful. */
export function exportAudit(actor: Actor, meta: Meta, input: { reason: string; filter: AuditFilter }) {
  return run(actor, "audit.read_all", async (q) => {
    const p = z.object({ reason: Reason, filter: AuditFilterSchema }).parse(input);
    // Filtered in the database, the same way as the screen's pages; at most 10,000 rows.
    const { rows } = await auditQuery(q, p.filter, { limit: 10_000 });
    if (!rows.length) refuse("There is nothing to export. Clear the filters first.");
    const cell = (x: string) => { let s = String(x); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return `"${s.replace(/"/g, '""')}"`; };
    const csv = [["When", "Who", "What", "Business", "Before", "After", "From", "Reason"],
      ...rows.map((r) => [new Date(r.at).toISOString(), r.who, r.action, r.business, r.before, r.after, r.ip, r.reason])]
      .map((r) => r.map(cell).join(",")).join("\n");
    await log(q, meta, { action: "audit.exported", reason: p.reason, field: "Entries", before: "—", after: String(rows.length) });
    return ok("Export started", { csv });
  });
}
