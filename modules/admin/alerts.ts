/**
 * System alerts and incidents for the super admin, raised by other modules in their own platform transaction.
 * Kept in one small file so a module that only needs to raise an alert depends on this, not on the whole console
 * (see F-100: moving it to the ops module is planned).
 */
import "server-only";
import type { Queryable } from "@/shared/db/client";

/**
 * Opens an incident for the super admin when a system part fails on its own (for example a provider's breaker
 * opening). Runs in the caller's platform transaction. Not announced to businesses; the super admin decides.
 */
export async function openSystemIncident(q: Queryable, i: { title: string; summary: string; affected: string[] }): Promise<void> {
  const open = (await q.query<{ n: number }>("select count(*)::int n from admin.incidents where title = $1 and status <> 'resolved' and resolved_at is null", [i.title])).rows[0].n;
  if (open) return; // one open incident per failure, not one per call
  await q.query("insert into admin.incidents(title, severity, summary, affected, notify) values ($1, 'major', $2, $3, false)", [i.title.slice(0, 200), i.summary.slice(0, 1000), JSON.stringify(i.affected)]);
}

const WHO = { privacy_deadline: "Scheduled check", email_delivery: "Email delivery report", research_failure: "Research runs", app_error: "Problem list", auto_fix: "Automatic fixer", sms: "SMS gateway checks" } as const;

/**
 * Raises a security alert for the super admin from scheduled work (for example a deletion request close to its
 * 30-day deadline). `ref` keeps it to one alert per cause: by default once ever, so a person who closes it isn't
 * alerted again for the same cause. With `again: true` a closed alert can be raised afresh, for causes that come back
 * (an SMS partner down next week is a new outage); still only one open at a time. Alert statuses are open,
 * investigating and closed (migration 0008); this used to test for 'resolved', which never matched, so "once ever"
 * was the real behaviour and stays the default. Never put personal data in the summary or detail.
 */
export async function raiseAlert(q: Queryable, a: { kind: "privacy_deadline" | "email_delivery" | "research_failure" | "app_error" | "auto_fix" | "sms"; severity: "low" | "medium" | "high"; summary: string; ref: string; label: string; tenantId?: string | null; again?: boolean }): Promise<boolean> {
  const open = (await q.query<{ n: number }>("select count(*)::int n from admin.security_alerts where kind = $1 and detail->>'ref' = $2 and (not $3 or status <> 'closed')",
    [a.kind, a.ref, a.again === true])).rows[0].n;
  if (open) return false;
  await q.query("insert into admin.security_alerts(tenant_id, kind, severity, summary, detail) values ($1, $2, $3, $4, $5::jsonb)",
    [a.tenantId ?? null, a.kind, a.severity, a.summary.slice(0, 300), JSON.stringify({ ref: a.ref, label: a.label, who: WHO[a.kind] })]);
  return true;
}
