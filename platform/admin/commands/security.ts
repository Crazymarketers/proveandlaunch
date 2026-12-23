/**
 * Console commands for security alerts (take, close, reopen, sign a person out) and incidents (updates, notices,
 * status).
 * Split out of commands.ts (review 2026-12-20, finding F-102) so one feature's fix can't disturb the others; every
 * command still checks its permission on the server, runs in one platform transaction and audits in that transaction
 * (./common.ts).
 */
import "server-only";
import { z } from "zod";
import { type Actor } from "@/platform/identity";
import { publish } from "@/shared/events/outbox";
import { revokeAllSessions } from "@/platform/identity";
import { type Meta, Reason, log, ok, refuse, run } from "./common";

// ---------- Security alerts ----------

/**
 * Moves a security alert between open, investigating and closed. Closing needs a reason; audited in the same
 * transaction.
 */
export function setAlertStatus(actor: Actor, meta: Meta, input: { id: string; to: "open" | "investigating" | "closed"; reason?: string }) {
  return run(actor, "platform.security", async (q) => {
    const p = z.object({ id: z.string().uuid(), to: z.enum(["open", "investigating", "closed"]), reason: z.string().max(1000).optional() }).parse(input);
    if (p.to === "closed") Reason.parse(p.reason ?? "");
    const a = (await q.query("select * from admin.security_alerts where id = $1", [p.id])).rows[0] ?? refuse("That alert no longer exists.");
    if (a.status === p.to) return ok("Nothing to change");
    await q.query("update admin.security_alerts set status = $2, resolved_at = $3, resolved_by = $4 where id = $1",
      [a.id, p.to, p.to === "closed" ? new Date() : null, p.to === "closed" ? actor.userId : null]);
    const cap = (s: string) => s[0].toUpperCase() + s.slice(1);
    const action = { investigating: "security.alert_taken", closed: "security.alert_closed", open: "security.alert_reopened" }[p.to];
    await log(q, meta, { action, tenantId: a.tenant_id, reason: p.reason || a.summary, field: "Alert", before: cap(a.status), after: cap(p.to), targetType: "alert", targetId: a.id });
    if (p.to === "closed") await publish(q, { type: "security.alert_resolved", tenantId: a.tenant_id, payload: { alertId: a.id } });
    return ok({ investigating: "You’re investigating this", closed: "Alert closed", open: "Alert reopened" }[p.to], { previous: a.status });
  });
}

/** Signs a person out of every session from a security alert, when their account may be in the wrong hands. */
export function signOutPerson(actor: Actor, meta: Meta, input: { alertId: string; reason: string }) {
  return run(actor, "platform.security", async (q) => {
    const p = z.object({ alertId: z.string().uuid(), reason: Reason }).parse(input);
    const a = (await q.query("select * from admin.security_alerts where id = $1", [p.alertId])).rows[0] ?? refuse("That alert no longer exists.");
    const userId: string | null = a.detail?.userId ?? null;
    if (userId) await revokeAllSessions(userId, q);
    await q.query("update admin.security_alerts set detail = detail || '{\"signedOut\": true}'::jsonb, status = case when status = 'open' then 'investigating' else status end where id = $1", [a.id]);
    await log(q, meta, { action: "security.signed_out", tenantId: a.tenant_id, reason: p.reason, field: "Sessions", before: "Active", after: "Signed out", targetType: "user", targetId: userId ?? undefined });
    if (userId) await publish(q, { type: "session.revoked_all", tenantId: a.tenant_id, payload: { userId } });
    return ok("Signed out everywhere");
  });
}

// ---------- Incidents ----------

const STAGES = ["investigating", "monitoring", "resolved"] as const;
/** Adds a written update to an incident's timeline. */
export function postIncidentUpdate(actor: Actor, meta: Meta, input: { id: string; body: string }) {
  return run(actor, "platform.security", async (q) => {
    const p = z.object({ id: z.string().uuid(), body: z.string().trim().min(1, "Write what changed first").max(2000) }).parse(input);
    const inc = (await q.query("select * from admin.incidents where id = $1", [p.id])).rows[0] ?? refuse("That incident no longer exists.");
    await q.query("insert into admin.incident_updates(incident_id, body, author_id) values ($1,$2,$3)", [inc.id, p.body, actor.userId]);
    await log(q, meta, { action: "incident.update", reason: p.body.slice(0, 200), targetType: "incident", targetId: inc.id });
    await publish(q, { type: "incident.updated", tenantId: null, payload: { incidentId: inc.id, status: inc.status } });
    return ok("Update posted" + (inc.notify ? " to affected businesses" : ""));
  });
}
/** Chooses whether businesses are told about an incident's updates or they stay internal. */
export function setIncidentNotify(actor: Actor, meta: Meta, input: { id: string; notify: boolean }) {
  return run(actor, "platform.security", async (q) => {
    const p = z.object({ id: z.string().uuid(), notify: z.boolean() }).parse(input);
    await q.query("update admin.incidents set notify = $2 where id = $1", [p.id, p.notify]);
    await log(q, meta, { action: "incident.notify", field: "Notify businesses", before: p.notify ? "Off" : "On", after: p.notify ? "On" : "Off", targetType: "incident", targetId: p.id });
    return ok(p.notify ? "Businesses will be told about updates" : "Updates stay internal");
  });
}
/**
 * Moves an incident to its next stage (investigating, identified, monitoring, resolved); a resolved incident can be
 * reopened.
 */
export function advanceIncident(actor: Actor, meta: Meta, input: { id: string }) {
  return run(actor, "platform.security", async (q) => {
    const id = z.string().uuid().parse(input.id);
    const inc = (await q.query("select * from admin.incidents where id = $1", [id])).rows[0] ?? refuse("That incident no longer exists.");
    const i = STAGES.indexOf(inc.status === "identified" ? "investigating" : inc.status);
    const next = inc.status === "resolved" ? "investigating" : STAGES[i + 1];
    // Incidents can be about any part of the platform, so the automatic notes name none.
    const note = next === "monitoring" ? "Working normally again. Watching it." : next === "resolved" ? "Resolved. Anything that was waiting has finished." : "Reopened. Looking again.";
    await q.query("update admin.incidents set status = $2, resolved_at = $3 where id = $1", [id, next, next === "resolved" ? new Date() : null]);
    await q.query("insert into admin.incident_updates(incident_id, body, author_id) values ($1,$2,$3)", [id, note, actor.userId]);
    const cap = (s: string) => s[0].toUpperCase() + s.slice(1);
    await log(q, meta, { action: "incident.status", reason: inc.title, field: "Incident", before: cap(inc.status), after: cap(next), label: `Incident ${next}` });
    await publish(q, next === "resolved"
      ? { type: "incident.resolved", tenantId: null, payload: { incidentId: id } }
      : { type: "incident.updated", tenantId: null, payload: { incidentId: id, status: next } });
    return ok(`Incident is now ${next}`);
  });
}
