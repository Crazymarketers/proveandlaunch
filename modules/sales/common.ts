/**
 * Shared plumbing for the sales module's commands: the Result shape, refusals the person can act on, and `run`/`read`
 * wrappers that check a permission on the server, open the business's RLS transaction and refuse writes when the
 * account is read-only.
 */

import "server-only";
import { z } from "zod";
import { assertCan, can, type Actor, type Permission } from "@/modules/identity/permissions";
import { withTenant } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { audit } from "@/shared/security/audit";
import { ProviderUnavailable } from "@/modules/integrations/prospects";
import { assertWritable, ReadOnlyAccount } from "@/modules/billing/standing";

/** The caller's IP and user agent, for the audit log. */
export type Meta = { ip: string; userAgent: string };
/** What every sales command returns: data and a message, or an error with the field it belongs to. */
export type Result<T = undefined> = { ok: true; message: string; data: T } | { ok: false; error: string; field?: string };
/** A successful result with a message. */
export const ok = <T>(data: T, message = "Done"): Result<T> => ({ ok: true, message, data });

/** A refusal the screen shows to the person. */
export class UserError extends Error { constructor(msg: string, public field?: string) { super(msg); } }
/** Throws a UserError. */
export const refuse = (msg: string, field?: string): never => { throw new UserError(msg, field); };

/**
 * A checked business transaction: query handle, business, user, whether they're the owner (owner-only actions) and
 * whether they see every seller's work (`sales.team`: owner, sales co-admin, sales manager).
 */
export type Ctx = { q: Queryable; tenantId: string; userId: string; isOwner: boolean; seesTeam: boolean };

/**
 * Runs one sales action: checks the permission on the server, then works inside one business transaction.
 * Mistakes the person can fix come back as { ok: false }; anything else is a real error.
 */
export async function run<T>(actor: Actor, perm: Permission, fn: (c: Ctx) => Promise<Result<T>>): Promise<Result<T>> {
  assertCan(actor, perm, { tenantId: actor.tenantId });
  const tenantId = actor.tenantId!;
  try {
    const seesTeam = can(actor, "sales.team", { tenantId });
    return await withTenant({ tenantId, userId: actor.userId, role: actor.role as "owner" | "sales" }, (q) =>
      fn({ q, tenantId, userId: actor.userId, isOwner: actor.role === "owner", seesTeam }));
  } catch (e) {
    if (e instanceof UserError) return e.field ? { ok: false, error: e.message, field: e.field } : { ok: false, error: e.message };
    if (e instanceof z.ZodError) {
      const i = e.issues[0];
      const field = typeof i?.path[0] === "string" ? i.path[0] : undefined;
      return field ? { ok: false, error: i?.message ?? "Check the details and try again.", field } : { ok: false, error: i?.message ?? "Check the details and try again." };
    }
    if (e instanceof ProviderUnavailable) return { ok: false, error: "We couldn’t reach the company data just now. Nothing was charged. Try again." };
    if (e instanceof ReadOnlyAccount) return { ok: false, error: e.message };
    throw e;
  }
}

/**
 * First line of every command that sells, spends credits or changes the pipeline: refused while the account is
 * read-only after an unpaid bill. Reading, opt-outs, suppression, hang-ups and handovers stay open.
 */
export const writable = (c: Ctx) => assertWritable(c.q, c.tenantId, c.isOwner ? "owner" : "team");

/** Read-only variant: same checks, returns the value. */
export function read<T>(actor: Actor, fn: (c: Ctx) => Promise<T>): Promise<Result<T>> {
  return run(actor, "sales.workspace", async (c) => ok(await fn(c)));
}

/** Writes an audit entry for a sales action in the current transaction. */
export const log = (c: Ctx, meta: Meta, e: { action: string; targetType: string; targetId: string; label: string; field?: string; before?: string; after?: string }) =>
  audit(c.q, { action: e.action, targetType: e.targetType, targetId: e.targetId, reason: null, ip: meta.ip, userAgent: meta.userAgent,
    metadata: { label: e.label, field: e.field ?? "—", before: e.before ?? "—", after: e.after ?? "—" } });

/** A UUID field with a message naming what it is. */
export const Id = (what: string) => z.string().uuid(what);
