import "server-only";
import { withPlatform, SYSTEM_USER_ID } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { raiseAlert } from "@/modules/admin/alerts";
import { cleanArea, cleanMessage, cleanStack, cleanType, fingerprint, sortProblem, type Sort, type Source } from "./clean";

/**
 * The problem list. Every error caught while people use the app (server pages, actions and routes, background job
 * steps, browser error screens) is cleaned, grouped by fingerprint and counted here, so the scheduled fixer and the
 * super admin see one row per bug instead of a flood of log lines.
 *
 * Recording is fail-safe: it never throws, never blocks for long, and if the database itself is the problem it falls
 * back to the log line the caller already wrote (and Sentry). Each Worker isolate writes at most 60 times a minute.
 */

/** What callers hand over: where it was caught and the error itself. Everything is cleaned before it is stored. */
export type ProblemInput = { source: Source; area?: string; error: unknown };

/** One row on the Health page. No fingerprint, no stack: people see the plain summary and how far the fix got. */
export type ProblemRow = {
  id: string; source: Source; area: string; errorType: string; message: string; sort: Sort; status: string;
  count: number; regressions: number; firstSeen: Date; lastSeen: Date; fixPr: number | null; fixNote: string | null;
};

const MAX_WRITES_PER_MINUTE = 60;
const WATCH_PROMOTE_PER_DAY = 5;
const SPIKE_PER_HOUR = 50;
const MAX_NEW_BROWSER_PER_HOUR = 100;
let windowStart = 0, writes = 0;
/** Tests reset the per-isolate write limit. */
export function resetProblemLimiter() { windowStart = 0; writes = 0; }

function allowWrite(): boolean {
  const now = Date.now();
  if (now - windowStart > 60_000) { windowStart = now; writes = 0; }
  if (writes >= MAX_WRITES_PER_MINUTE) return false;
  writes++;
  return true;
}

function describe(error: unknown): { errorType: string; message: string; stack: string | null } {
  try {
    if (error instanceof Error) return { errorType: cleanType(error.name), message: cleanMessage(error.message), stack: cleanStack(error.stack) };
    if (error && typeof error === "object") {
      const e = error as { name?: unknown; message?: unknown; stack?: unknown };
      return { errorType: cleanType(typeof e.name === "string" ? e.name : undefined), message: cleanMessage(typeof e.message === "string" ? e.message : "(no message)"), stack: cleanStack(typeof e.stack === "string" ? e.stack : undefined) };
    }
    return { errorType: "Error", message: cleanMessage(typeof error === "string" ? error : "(no message)"), stack: null };
  } catch {
    return { errorType: "Error", message: "(unreadable error)", stack: null };
  }
}

type Existing = { id: string; status: string; sort: Sort; hour_fresh: boolean; hour_count: number; day_fresh: boolean; day_count: number; regressions: number; hour_started: Date };

/** Records one occurrence. Never throws. */
export async function recordProblem(i: ProblemInput): Promise<void> {
  try {
    if (!allowWrite()) return;
    const d = describe(i.error);
    const area = cleanArea(i.area);
    const fp = fingerprint({ source: i.source, area, errorType: d.errorType, message: d.message });
    const sort = sortProblem(d);
    await withPlatform({ userId: SYSTEM_USER_ID }, async (q) => {
      const old = (await q.query<Existing>(
        `select id, status, sort, hour_count, day_count, regressions, hour_started,
                hour_started > now() - interval '1 hour' as hour_fresh, day_started > now() - interval '1 day' as day_fresh
           from ops.problems where fingerprint = $1 for update`, [fp])).rows[0];
      if (!old) {
        // Anyone can send a browser report, so new browser problems are capped per hour: a flood can't fill the table.
        if (i.source === "browser" && (await q.query<{ n: number }>("select count(*)::int n from ops.problems where source = 'browser' and first_seen > now() - interval '1 hour'")).rows[0].n >= MAX_NEW_BROWSER_PER_HOUR) return;
        const r = (await q.query<{ id: string; inserted: boolean }>(
          `insert into ops.problems(fingerprint, source, area, error_type, message, stack, sort) values ($1,$2,$3,$4,$5,$6,$7)
           on conflict (fingerprint) do update set count = ops.problems.count + 1, last_seen = now()
           returning id, (xmax = 0) as inserted`, [fp, i.source, area, d.errorType, d.message, d.stack, sort])).rows[0];
        if (r.inserted && sort === "needs_you") await alertNeedsYou(q, r.id, d.message);
        return;
      }
      const hourCount = old.hour_fresh ? old.hour_count + 1 : 1;
      const dayCount = old.day_fresh ? old.day_count + 1 : 1;
      const regressed = old.status === "fix_merged" || old.status === "fixed";
      const newSort: Sort = old.sort === "watch" && dayCount >= WATCH_PROMOTE_PER_DAY ? "claude_fix" : old.sort;
      const r = (await q.query<{ hour_started: Date }>(
        `update ops.problems set count = count + 1, last_seen = now(), stack = coalesce($2, stack), sort = $3,
                hour_count = $4, hour_started = case when $5 then hour_started else now() end,
                day_count = $6, day_started = case when $7 then day_started else now() end,
                regressions = regressions + $8::int,
                status = case when $9 then 'open' else status end,
                status_changed_at = case when $9 then now() else status_changed_at end
          where id = $1 returning hour_started`,
        [old.id, d.stack, newSort, hourCount, old.hour_fresh, dayCount, old.day_fresh, regressed ? 1 : 0, regressed])).rows[0];
      if (hourCount === SPIKE_PER_HOUR)
        await raiseAlert(q, { kind: "app_error", severity: "high", ref: `spike:${old.id}:${r.hour_started.toISOString().slice(0, 13)}`, label: "Problem list",
          summary: `Error spike: ${SPIKE_PER_HOUR}+ times in an hour on ${area}: ${d.message}` });
      if (regressed)
        await raiseAlert(q, { kind: "auto_fix", severity: "high", ref: `regressed:${old.id}:${old.regressions + 1}`, label: "Automatic fixer",
          summary: `A fix that went live didn't hold; the error is back on ${area}: ${d.message}` });
    });
  } catch (e) {
    try { console.error(JSON.stringify({ level: "error", msg: "problem not recorded", error: String((e as Error)?.message ?? e).slice(0, 200) })); } catch { /* nothing left to do */ }
  }
}

function alertNeedsYou(q: Queryable, id: string, message: string) {
  return raiseAlert(q, { kind: "app_error", severity: "medium", ref: `needs:${id}`, label: "Problem list", summary: `Needs you: ${message}` });
}

/** The problem list for the Health page: needs-a-person first, then by most recent. Closed problems drop off after 7 days. */
export async function listProblems(q: Queryable, limit = 50): Promise<ProblemRow[]> {
  const r = await q.query(
    `select id, source, area, error_type, message, sort, status, count, regressions, first_seen, last_seen, fix_pr, fix_note
       from ops.problems
      where status not in ('fixed','not_a_bug','ignored') or status_changed_at > now() - interval '7 days'
      order by (status in ('open','needs_person') and sort = 'needs_you') desc, (status in ('fixed','not_a_bug','ignored')) asc, last_seen desc
      limit $1`, [limit]);
  return r.rows.map((x) => ({ id: x.id, source: x.source, area: x.area, errorType: x.error_type, message: x.message, sort: x.sort, status: x.status,
    count: x.count, regressions: x.regressions, firstSeen: x.first_seen, lastSeen: x.last_seen, fixPr: x.fix_pr, fixNote: x.fix_note }));
}
