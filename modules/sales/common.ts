import "server-only";
import { z } from "zod";
import { assertCan, can, isTenantRole, type Actor, type Permission } from "@/modules/identity/permissions";
import { withTenant } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { audit } from "@/shared/security/audit";
import { ProviderUnavailable } from "@/modules/integrations/prospects";

export type Meta = { ip: string; userAgent: string };
export type Result<T = undefined> = { ok: true; message: string; data: T } | { ok: false; error: string; field?: string };
export const ok = <T>(data: T, message = "Done"): Result<T> => ({ ok: true, message, data });

export class UserError extends Error { constructor(msg: string, public field?: string) { super(msg); } }
export const refuse = (msg: string, field?: string): never => { throw new UserError(msg, field); };

/** seesTeam: owner, sales co-admin and sales manager work every seller's leads; everyone else only their own. */
export type Ctx = { q: Queryable; tenantId: string; userId: string; seesTeam: boolean };

/**
 * Runs one sales action: checks the permission on the server, then works inside one business transaction.
 * Mistakes the person can fix come back as { ok: false }; anything else is a real error.
 */
export async function run<T>(actor: Actor, perm: Permission, fn: (c: Ctx) => Promise<Result<T>>): Promise<Result<T>> {
  assertCan(actor, perm, { tenantId: actor.tenantId });
  const tenantId = actor.tenantId!;
  try {
    if (!isTenantRole(actor.role)) throw new Error("unreachable: assertCan admits business roles only");
    const seesTeam = can(actor, "sales.team", { tenantId });
    return await withTenant({ tenantId, userId: actor.userId, role: actor.role }, (q) => fn({ q, tenantId, userId: actor.userId, seesTeam }));
  } catch (e) {
    if (e instanceof UserError) return e.field ? { ok: false, error: e.message, field: e.field } : { ok: false, error: e.message };
    if (e instanceof z.ZodError) {
      const i = e.issues[0];
      const field = typeof i?.path[0] === "string" ? i.path[0] : undefined;
      return field ? { ok: false, error: i?.message ?? "Check the details and try again.", field } : { ok: false, error: i?.message ?? "Check the details and try again." };
    }
    if (e instanceof ProviderUnavailable) return { ok: false, error: "We couldn’t reach the company data just now. Nothing was charged. Try again." };
    throw e;
  }
}

/** Read-only variant: same checks, returns the value. */
export function read<T>(actor: Actor, fn: (c: Ctx) => Promise<T>): Promise<Result<T>> {
  return run(actor, "sales.workspace", async (c) => ok(await fn(c)));
}

export const log = (c: Ctx, meta: Meta, e: { action: string; targetType: string; targetId: string; label: string; field?: string; before?: string; after?: string }) =>
  audit(c.q, { action: e.action, targetType: e.targetType, targetId: e.targetId, reason: null, ip: meta.ip, userAgent: meta.userAgent,
    metadata: { label: e.label, field: e.field ?? "—", before: e.before ?? "—", after: e.after ?? "—" } });

export const Id = (what: string) => z.string().uuid(what);
