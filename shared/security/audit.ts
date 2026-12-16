/**
 * The audit log. Every sensitive action writes one row here in the same transaction as the change itself, so the
 * change and its record commit or roll back together. Rows are append-only (no update/delete grants).
 */

import { z } from "zod";
import type { Queryable } from "@/shared/db/client";

const Entry = z.object({
  action: z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/, "Use a dotted lowercase action, like team.role_changed"),
  tenantId: z.string().uuid().nullish(),
  targetType: z.string().max(60).nullish(),
  targetId: z.string().max(200).nullish(),
  reason: z.string().max(1000).nullish(),
  ip: z.string().max(100).nullish(),
  userAgent: z.string().max(400).nullish(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});
/** One audit row as callers pass it: action, target, optional reason and small metadata (never secrets). */
export type AuditEntry = z.input<typeof Entry>;

/**
 * Appends to the audit log inside the caller's transaction. The actor comes from the signed context,
 * so callers can't misattribute an action. Never put secrets or full keys in metadata.
 */
export async function audit(q: Queryable, entry: AuditEntry): Promise<number> {
  const e = Entry.parse(entry);
  const r = await q.query<{ id: string }>(
    `insert into platform.audit_log(tenant_id, actor_user_id, actor_role, action, target_type, target_id, reason, ip, user_agent, metadata)
     values (coalesce($1::uuid, app.current_tenant()), app.current_user_id(), app.current_role(), $2, $3, $4, $5, $6, $7, $8::jsonb)
     returning id`,
    [e.tenantId ?? null, e.action, e.targetType ?? null, e.targetId ?? null, e.reason ?? null, e.ip ?? null, e.userAgent ?? null,
     JSON.stringify(e.metadata ?? {})],
  );
  return Number(r.rows[0].id);
}

/**
 * How many times the signed-in person did `action` in the current business in the last `minutes`. Lets a command put
 * a ceiling on something people could repeat to learn things (S-203: owners testing which emails have accounts),
 * using the audit log as the record so there's no second counter to keep in step. Uses the (tenant_id, at) index.
 */
export async function countMine(q: Queryable, action: string, minutes: number): Promise<number> {
  const r = await q.query<{ n: number }>(
    `select count(*)::int n from platform.audit_log
     where tenant_id = app.current_tenant() and at > now() - make_interval(mins => $2)
       and actor_user_id = app.current_user_id() and action = $1`, [action, minutes]);
  return r.rows[0].n;
}
