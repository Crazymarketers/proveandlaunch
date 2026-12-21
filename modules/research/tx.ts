/** Shared by the research module's files: one checked business transaction, and refusals the person can act on. */
import "server-only";
import { recordingsKeyReady } from "@/shared/security/crypto";
import { z } from "zod";
import { assertCan, type Actor, type Permission } from "@/modules/identity/permissions";
import { ReadOnlyAccount } from "@/modules/billing/standing";
import { withTenant } from "@/shared/db/tenant";
import { ConsentRequired } from "@/modules/disclaimer";
import type { Queryable } from "@/shared/db/client";

/** What every research command returns: a message on success, or an error the screen can show (and its field). */
export type Result<T = undefined> = { ok: true; message: string; data: T } | { ok: false; error: string; field?: string };
/** A checked business transaction: the query handle, business, user and role. */
export type Ctx = { q: Queryable; tenantId: string; userId: string; role: Actor["role"]; actor: Actor };

/** A refusal the screen shows to the person (with the field it belongs to). */
export class Refusal extends Error { constructor(msg: string, public field?: string) { super(msg); } }
/** Throws a Refusal. */
export const refuse = (msg: string, field?: string): never => { throw new Refusal(msg, field); };
/** A successful result with a message. */
export const ok = <T>(data: T, message = "Done"): Result<T> => ({ ok: true, message, data });

/**
 * One business transaction, checked on the server first (`perm`, default research.workspace: owners and marketing).
 * Mistakes the person can fix come back as { ok: false }; anything else is thrown.
 */
export async function tx<T>(actor: Actor, fn: (c: Ctx) => Promise<Result<T>>, perm: Permission = "research.workspace"): Promise<Result<T>> {
  assertCan(actor, perm, { tenantId: actor.tenantId });
  const tenantId = actor.tenantId!;
  try {
    return await withTenant({ tenantId, userId: actor.userId, role: actor.role as "owner" }, (q) => fn({ q, tenantId, userId: actor.userId, role: actor.role, actor }));
  } catch (e) {
    if (e instanceof Refusal) return e.field ? { ok: false, error: e.message, field: e.field } : { ok: false, error: e.message };
    if (e instanceof z.ZodError) {
      const i = e.issues[0];
      const msg = i?.code === "unrecognized_keys" ? "Some of those details aren’t recognised. Reload the page and try again." : i?.message ?? "Check the details and try again.";
      return { ok: false, error: msg, field: i?.path.join(".") || undefined };
    }
    if (e instanceof ReadOnlyAccount) return { ok: false, error: e.message };
    // field "consent": the screen sends the person to read and accept the AI simulation disclaimer.
    if (e instanceof ConsentRequired) return { ok: false, error: e.message, field: "consent" };
    throw e;
  }
}

/** What a business sees when the server can't store files yet (the encryption secret is missing). */
export const STORAGE_OFF = "File uploads aren’t switched on for this site yet. We’ve logged it for the team; try again later.";
/**
 * Refuses an upload when files can't be stored on this server. The missing secret is named in the server log only,
 * never to the business.
 */
export function assertStorageReady(what: string): void {
  if (recordingsKeyReady()) return;
  console.error(`[research] ${what} refused: RECORDINGS_ENCRYPTION_KEY is not set (or not 32 bytes) on this server`);
  refuse(STORAGE_OFF, "file");
}
