/**
 * Support access, the business side: the owner sees ProveAndLaunch's requests to look inside their business and says
 * yes or no. Exported for the owner screens, so no other module reads admin.support_access (CLAUDE.md rule 6).
 *
 * The database enforces the rest (migration 0053): only admin.decide_support_access() can change a request from a
 * business, only for that business's owner, and platform staff can read a business's content only while a session the
 * owner approved is open and inside its time limit.
 */
import "server-only";
import { z } from "zod";
import { assertCan, type Actor } from "@/modules/identity/permissions";
import { ForbiddenError } from "@/modules/identity/errors";
import { withTenant } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { audit } from "@/shared/security/audit";
import { publish } from "@/shared/events/outbox";

/** Who made the request (client address and browser), copied onto every audit entry. */
export type Meta = { ip: string; userAgent: string };
/** What a support access command returns: a message, or a plain error. */
export type Result = { ok: true; message: string } | { ok: false; error: string };

/** A request as the owner sees it. Staff are named only as "ProveAndLaunch support". */
export type SupportRequest = { id: string; reason: string; status: "waiting" | "approved" | "open" | "ended" | "cancelled" | "refused"; askedAt: Date; until: Date | null };

/** Approval lapses if support hasn't opened the session within this time (set in migration 0053). */
export const APPROVAL_HOURS = 24;

/** The business's support requests, newest first. Runs inside the caller's business transaction (RLS keeps it there). */
export async function requestsForBusiness(q: Queryable, tenantId: string, limit = 20): Promise<SupportRequest[]> {
  const r = await q.query<{ id: string; reason: string; status: SupportRequest["status"]; created_at: Date; expires_at: Date | null; approval_expires_at: Date | null }>(
    `select id, reason, status, created_at, expires_at, approval_expires_at from admin.support_access
     where tenant_id = $1 order by created_at desc limit $2`, [tenantId, limit]);
  return r.rows.map((x) => ({ id: x.id, reason: x.reason, status: x.status, askedAt: x.created_at,
    until: x.status === "open" ? x.expires_at : x.status === "approved" ? x.approval_expires_at : null }));
}

const Decide = z.object({ id: z.string().uuid(), approve: z.boolean() });

/**
 * The owner approves or refuses a waiting request. Owners only (checked here and again in the database function).
 * Audited as the owner in the same transaction, and announced on the outbox so the console can update.
 */
export async function decide(actor: Actor, meta: Meta, input: { id: string; approve: boolean }): Promise<Result> {
  try { assertCan(actor, "business.settings", { tenantId: actor.tenantId }); }
  catch (e) { if (e instanceof ForbiddenError) return { ok: false, error: "Only the owner can decide this." }; throw e; }
  const p = Decide.safeParse(input);
  if (!p.success || !actor.tenantId) return { ok: false, error: "That request no longer exists." };
  const tenantId = actor.tenantId;
  return withTenant({ tenantId, userId: actor.userId, role: "owner" }, async (q) => {
    const r = (await q.query<{ outcome: "approved" | "refused" | "changed" | "gone"; reason: string | null }>(
      "select * from admin.decide_support_access($1, $2)", [p.data.id, p.data.approve])).rows[0];
    if (r.outcome === "gone") return { ok: false, error: "That request no longer exists." };
    if (r.outcome === "changed") return { ok: false, error: "That request has already changed. Refresh to see where it is." };
    const approved = r.outcome === "approved";
    await audit(q, { action: approved ? "support_access.approved" : "support_access.refused", tenantId, reason: r.reason, ip: meta.ip, userAgent: meta.userAgent,
      targetType: "support_access", targetId: p.data.id, metadata: { field: "Access", before: "Waiting for consent", after: approved ? "Approved" : "Refused" } });
    await publish(q, { type: approved ? "support_access.approved" : "support_access.refused", tenantId, payload: { requestId: p.data.id } });
    return { ok: true, message: approved
      ? `Approved. Support can open a read-only session within ${APPROVAL_HOURS} hours, for up to 60 minutes.`
      : "Refused. Support can’t look inside your business." };
  });
}
