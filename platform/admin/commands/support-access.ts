/**
 * Console commands for support access: staff ask a business's owner for access, and the request is updated or ended.
 * Split out of commands.ts (review 2026-12-20, finding F-102) so one feature's fix can't disturb the others; every
 * command still checks its permission on the server, runs in one platform transaction and audits in that transaction
 * (./common.ts).
 */
import "server-only";
import { z } from "zod";
import { type Actor } from "@/platform/identity";
import { publish } from "@/shared/events/outbox";
import * as Dir from "@/platform/identity";
import { Id, type Meta, log, ok, refuse, run, tenant } from "./common";

// ---------- Support access ----------

const ACCESS_MINUTES = 60;
/**
 * Asks a business's owner for support access to its data. Staff can't see a business's data without the owner's
 * approval, so the reason is shown to the owner.
 */
export function requestAccess(actor: Actor, meta: Meta, input: { tenantId: string; reason: string }) {
  return run(actor, "business.manage_all", async (q) => {
    const p = z.object({ tenantId: Id, reason: z.string().trim().min(8, "Say why in a few words. The owner reads this.").max(500) }).parse(input);
    const t = await tenant(q, p.tenantId);
    if ((await q.query("select 1 from admin.support_access where tenant_id = $1 and status in ('waiting','approved','open')", [t.id])).rowCount) refuse("There is already an open request for this business.");
    const id = (await q.query<{ id: string }>("insert into admin.support_access(tenant_id, requested_by, reason, scope) values ($1,$2,$3,'activity') returning id", [t.id, actor.userId, p.reason])).rows[0].id;
    await log(q, meta, { action: "support_access.requested", tenantId: t.id, reason: p.reason, field: "Access", before: "Closed", after: "Waiting for consent" });
    await publish(q, { type: "support_access.requested", tenantId: t.id, payload: { requestId: id, scope: "activity" } });
    const owner = (await Dir.listOwners(q, t.id))[0]?.name ?? "the owner";
    return ok(`Request sent to ${owner}`);
  });
}

/**
 * Moves a support access request along its allowed steps (waiting, approved, open, ended, or cancelled). Steps out
 * of order are refused so access can't be reopened silently.
 */
export function updateAccess(actor: Actor, meta: Meta, input: { id: string; to: "cancelled" | "approved" | "open" | "ended" }) {
  return run(actor, "business.manage_all", async (q) => {
    const p = z.object({ id: z.string().uuid(), to: z.enum(["cancelled", "approved", "open", "ended"]) }).parse(input);
    const a = (await q.query("select a.* from admin.support_access a where a.id = $1", [p.id])).rows[0] ?? refuse("That request no longer exists.");
    const allowed: Record<string, string[]> = { cancelled: ["waiting", "approved"], approved: ["waiting"], open: ["approved"], ended: ["open"] };
    if (!allowed[p.to].includes(a.status)) refuse("That request has already changed. Refresh to see where it is.");
    // Owner consent comes from the owner's Settings → Security (platform/admin/support.ts). Outside production the console can
    // still simulate it for demos; in production only the owner can approve.
    if (p.to === "approved" && process.env.APP_ENV === "production") refuse("Only the owner can approve access.");
    // An owner's approval lapses if the session isn't opened in time (migration 0053). Simulated approvals have no expiry.
    if (p.to === "open" && a.approval_expires_at && new Date(a.approval_expires_at).getTime() <= Date.now()) refuse("The owner’s approval has lapsed. Send a new request.");
    if (p.to === "open" && (await q.query("select 1 from admin.support_access where status = 'open' and expires_at > now()")).rowCount) refuse("End the open session first.");
    await q.query(`update admin.support_access set status = $2, opened_at = case when $2 = 'open' then now() else opened_at end,
      expires_at = case when $2 = 'open' then now() + make_interval(mins => $3) else expires_at end where id = $1`, [p.id, p.to, ACCESS_MINUTES]);
    const words = { cancelled: ["support_access.cancelled", "Waiting for consent", "Cancelled", "Request cancelled"], approved: ["support_access.approved", "Waiting for consent", "Approved", "Approved (simulated)"],
      open: ["support_access.opened", "Closed", "Open, read-only", `Session open for ${ACCESS_MINUTES} minutes`], ended: ["support_access.ended", "Open", "Closed", "Session ended"] }[p.to];
    await log(q, meta, { action: words[0], tenantId: a.tenant_id, reason: a.reason, field: "Access", before: words[1], after: words[2] });
    if (p.to === "open") await publish(q, { type: "support_access.granted", tenantId: a.tenant_id, payload: { requestId: a.id, until: new Date(Date.now() + ACCESS_MINUTES * 60_000).toISOString() } });
    if (p.to === "ended") await publish(q, { type: "support_access.ended", tenantId: a.tenant_id, payload: { requestId: a.id } });
    return ok(words[3]);
  });
}
