import "server-only";
import { z } from "zod";
import { withPlatform, SYSTEM_USER_ID } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import { raiseAlert } from "@/modules/admin/alerts";
import { cleanMessage } from "./clean";

/**
 * What the scheduled fixer may read and write, behind /api/ops/feed. Protected by the gate (modules/ops/gate.ts):
 * an automatic fix can never change this file.
 *
 * Read: open "Claude can fix" problems (cleaned fields only), live fixes still being watched, and how many automatic
 * merges are left today. Write: only the next step of a fix, in order. Every step is audited; a fix going live, a
 * rollback and a hand-over to a person each raise an alert that the existing sender passes to Slack/email.
 */

/** Most automatic fixes that may go live in 24 hours. More than that and something bigger is wrong: a person looks. */
export const MAX_MERGES_PER_DAY = 3;
/** A fix attempt that hasn't moved for this long goes back in the queue. */
const STALE_HOURS = 6;
/** How long a live fix is watched before the fixer may call it fixed. */
export const WATCH_HOURS = 24;

const asSystem = <T>(fn: Parameters<typeof withPlatform<T>>[1]) => withPlatform<T>({ userId: SYSTEM_USER_ID }, fn);

/** The fixer's queue. */
export async function fixerQueue(limit = 10) {
  return asSystem(async (q) => {
    const problems = (await q.query(
      `select id, source, area, error_type, message, stack, count, regressions, first_seen, last_seen
         from ops.problems
        where sort = 'claude_fix' and (status = 'open' or (status = 'fixing' and status_changed_at < now() - make_interval(hours => $2)))
        order by regressions desc, count desc, last_seen desc limit $1`, [limit, STALE_HOURS])).rows
      .map((r) => ({ id: r.id, source: r.source, area: r.area, errorType: r.error_type, message: r.message, stack: r.stack, count: r.count,
        regressions: r.regressions, firstSeen: r.first_seen, lastSeen: r.last_seen, autoMergeAllowed: r.source !== "browser" }));
    const watching = (await q.query(
      `select id, fix_pr, fix_merged_at, last_seen > fix_merged_at as came_back, fix_merged_at < now() - make_interval(hours => $1) as watched_long_enough
         from ops.problems where status = 'fix_merged' order by fix_merged_at`, [WATCH_HOURS])).rows
      .map((r) => ({ id: r.id, pr: r.fix_pr, mergedAt: r.fix_merged_at, cameBack: r.came_back, readyToClose: r.watched_long_enough && !r.came_back }));
    const merged = (await q.query<{ n: number }>("select count(*)::int n from ops.problems where fix_merged_at > now() - interval '1 day'")).rows[0].n;
    return { problems, watching, mergesLeftToday: Math.max(0, MAX_MERGES_PER_DAY - merged) };
  });
}

/** The steps of a fix, and which states each may follow. */
const STEPS = {
  fixing: { from: ["open", "fixing"], to: "fixing" },
  release: { from: ["fixing"], to: "open" },
  pr_opened: { from: ["open", "fixing"], to: "pr_opened" },
  merged: { from: ["fixing", "pr_opened"], to: "fix_merged" },
  fixed: { from: ["fix_merged"], to: "fixed" },
  reverted: { from: ["fix_merged", "fixed"], to: "needs_person" },
  needs_person: { from: ["open", "fixing", "pr_opened"], to: "needs_person" },
  not_a_bug: { from: ["open", "fixing"], to: "not_a_bug" },
} as const;

/** What the fixer reports. A PR number is required for the steps that have one. */
export const Report = z.object({
  id: z.string().uuid(),
  action: z.enum(Object.keys(STEPS) as [keyof typeof STEPS, ...(keyof typeof STEPS)[]]),
  pr: z.number().int().positive().max(1_000_000).optional(),
  note: z.string().max(2000).optional(),
}).refine((r) => !["pr_opened", "merged", "reverted"].includes(r.action) || r.pr !== undefined, { message: "This step needs the pull request number." });

/** Outcome of a report, mapped to an HTTP status by the route. */
export type ReportOutcome = { ok: true; status: string } | { ok: false; code: 404 | 409; error: string };

/** Moves one problem to the next step of its fix. Audited; alerts on live, rolled back and needs-a-person. */
export async function reportFix(r: z.infer<typeof Report>): Promise<ReportOutcome> {
  const step = STEPS[r.action];
  const note = r.note ? cleanMessage(r.note).slice(0, 300) : null;
  return asSystem(async (q) => {
    const p = (await q.query<{ status: string; message: string; area: string; watched: boolean }>(
      `select status, message, area, coalesce(fix_merged_at < now() - make_interval(hours => $2) and last_seen <= fix_merged_at, false) as watched
         from ops.problems where id = $1 for update`, [r.id, WATCH_HOURS])).rows[0];
    if (!p) return { ok: false, code: 404, error: "No such problem." };
    if (!(step.from as readonly string[]).includes(p.status)) return { ok: false, code: 409, error: `Can't go from ${p.status} to ${r.action}.` };
    if (r.action === "fixed" && !p.watched) return { ok: false, code: 409, error: `A live fix is watched for ${WATCH_HOURS} hours, with no repeat, before it counts as fixed.` };
    await q.query(
      `update ops.problems set status = $2, status_changed_at = now(), fix_pr = coalesce($3, fix_pr), fix_note = coalesce($4, fix_note),
              fix_merged_at = case when $5 then now() else fix_merged_at end where id = $1`,
      [r.id, step.to, r.action === "reverted" ? null : r.pr ?? null, note, r.action === "merged"]);
    await audit(q, { action: `ops.fix_${r.action}`, targetType: "problem", targetId: r.id, reason: note, metadata: { before: p.status, after: step.to, pr: r.pr ?? null } });
    const what = `${p.area}: ${p.message}`.slice(0, 200);
    if (r.action === "merged")
      await raiseAlert(q, { kind: "auto_fix", severity: "medium", ref: `merged:${r.pr}`, label: "Automatic fixer", summary: `Automatic fix went live (PR #${r.pr}) for ${what}${note ? `. ${note}` : ""}` });
    if (r.action === "reverted")
      await raiseAlert(q, { kind: "auto_fix", severity: "high", ref: `reverted:${r.pr}`, label: "Automatic fixer", summary: `An automatic fix was rolled back (PR #${r.pr}) for ${what}${note ? `. ${note}` : ""}` });
    if (r.action === "needs_person")
      await raiseAlert(q, { kind: "auto_fix", severity: "medium", ref: r.pr ? `review:${r.pr}` : `needs:${r.id}:fixer`, label: "Automatic fixer",
        summary: r.pr ? `A fix is ready but needs you to review it (PR #${r.pr}) for ${what}${note ? `. ${note}` : ""}` : `Claude can't fix this in code; it needs you: ${what}${note ? `. ${note}` : ""}` });
    return { ok: true, status: step.to };
  });
}
