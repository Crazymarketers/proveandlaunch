/**
 * What every console command shares: the result shape, plain refusals, `run` (server-side permission check, one
 * platform transaction, errors as plain messages), `log` (the audit entry in the same transaction) and the input
 * checks several commands use. Split out of commands.ts (review 2026-12-20, finding F-102).
 */
import "server-only";
import { z } from "zod";
import { assertCan, type Actor, type Permission } from "@/platform/identity";
import { AccountExists } from "@/platform/identity";
import { withPlatform } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { audit } from "@/shared/security/audit";
import * as Dir from "@/platform/identity";
import * as Ledger from "@/platform/billing";

/**
 * Who made the request (client address and browser), copied onto every audit entry so each console change can be
 * traced.
 */
export type Meta = { ip: string; userAgent: string };
/**
 * What every console command returns: a message to show, or a plain error. Commands never throw at the screen, so a
 * refused change reads as a sentence, not a crash.
 */
export type Result = { ok: true; message: string; data?: Record<string, unknown> } | { ok: false; error: string };
/** A successful result with the message the console shows. */
export const ok = (message: string, data?: Record<string, unknown>): Result => ({ ok: true, message, data });
/** A refused result: a plain sentence for the screen, never an error page. */
export const fail = (error: string): Result => ({ ok: false, error });

class UserError extends Error {}
/** Stops a command with a plain message; `run` turns it into a refused result and rolls the transaction back. */
export const refuse = (msg: string): never => { throw new UserError(msg); };

/** Every console command: server-side permission check, one platform transaction, errors as plain messages. */
export async function run(actor: Actor, perm: Permission, fn: (q: Queryable) => Promise<Result>): Promise<Result> {
  assertCan(actor, perm);
  try {
    return await withPlatform({ userId: actor.userId }, fn);
  } catch (e) {
    if (e instanceof UserError) return fail(e.message);
    if (e instanceof z.ZodError) return fail(e.issues[0]?.message ?? "Check the details and try again.");
    // Lost a race for the same email or username (S-204): a plain answer, not an error screen.
    if (e instanceof AccountExists) return fail(e.message);
    throw e;
  }
}

type LogEntry = { action: string; tenantId?: string | null; reason?: string | null; field?: string; before?: string; after?: string; label?: string; targetType?: string; targetId?: string };
/** Writes the console change to the audit log, inside the command's own transaction, with the field changed and its before and after. */
export function log(q: Queryable, meta: Meta, e: LogEntry) {
  return audit(q, {
    action: e.action, tenantId: e.tenantId ?? null, reason: e.reason ?? null, ip: meta.ip, userAgent: meta.userAgent,
    targetType: e.targetType, targetId: e.targetId,
    metadata: { field: e.field ?? "—", before: e.before ?? "—", after: e.after ?? "—", ...(e.label ? { label: e.label } : {}) },
  });
}

/** A short reason, required on changes that are saved in the audit log. */
export const Reason = z.string().trim().min(1, "Add a short reason. It’s saved in the audit log.").max(500);
/** A business id; a bad one reads as "no longer exists" rather than a validation error. */
export const Id = z.string().uuid("That business no longer exists.");

/** The business a command acts on, or a plain refusal if it no longer exists. */
export async function tenant(q: Queryable, id: string) {
  const t = (await Dir.getTenant(q, Id.parse(id))) ?? refuse("That business no longer exists.");
  return { id: t.id, name: t.name, status: t.status, plan_key: t.planKey, seats: t.seats, products: t.products, delete_after: t.deleteAfter };
}
/** The business's credit balance, from the one platform ledger (billing), never a copy of its own. */
export async function balance(q: Queryable, id: string) {
  return Ledger.balance(q, id);
}
