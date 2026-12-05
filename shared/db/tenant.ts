/**
 * Tenant isolation entry points. Every query in the app runs inside one of these wrappers:
 * - `withTenant()` for a business's users (RLS limits rows to that business),
 * - `withPlatform()` for super admin staff, `withSystem()` for background jobs acting for one business,
 * - `withAnonymous()` for the few pre-login lookups (sign-in, sign-up, reset).
 *
 * Each opens a transaction and sets an HMAC-signed context that Postgres verifies in `app.ctx()`; policies read it.
 */

import { createHmac } from "node:crypto";
import { getPool, type Queryable } from "./client";
import type { Role } from "@/modules/identity/permissions";

/** Who is acting inside a business: the business id, the user id and their business role. */
export type TenantContext = { tenantId: string; userId: string; role: Exclude<Role, "super_admin"> };
/** Who is acting as platform staff (super admin). Only the user id; there is no tenant. */
export type PlatformContext = { userId: string };

function signingKey(): Buffer {
  const k = process.env.CONTEXT_SIGNING_KEY;
  if (!k) throw new Error("CONTEXT_SIGNING_KEY is not set");
  return Buffer.from(k, "base64");
}

/** Signed context the database verifies in app.ctx(). SQL running as the app cannot forge it. */
export function signContext(payload: { t: string | null; u: string; r: Role | "system" }): string {
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
  const sig = createHmac("sha256", signingKey()).update(body).digest("hex");
  return `${body}.${sig}`;
}

async function run<T>(ctx: string | null, fn: (q: Queryable) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("begin");
    // is_local = true: the setting ends with this transaction, so pooled connections never leak context.
    await client.query("select set_config('app.ctx', $1, true)", [ctx ?? ""]);
    const out = await fn(client);
    await client.query("commit");
    return out;
  } catch (e) {
    await client.query("rollback").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** Runs fn in one transaction as a member of one business. RLS limits every query to that business. */
export function withTenant<T>(ctx: TenantContext, fn: (q: Queryable) => Promise<T>): Promise<T> {
  if (!ctx.tenantId) throw new Error("withTenant needs a tenantId");
  return run(signContext({ t: ctx.tenantId, u: ctx.userId, r: ctx.role }), fn);
}

/** Runs fn as platform staff (super admin). Only call after requireActor('platform.console'). */
export function withPlatform<T>(ctx: PlatformContext, fn: (q: Queryable) => Promise<T>): Promise<T> {
  return run(signContext({ t: null, u: ctx.userId, r: "super_admin" }), fn);
}

/** No context: only the security-definer sign-in functions return anything. */
export function withAnonymous<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
  return run(null, fn);
}

/**
 * Switches an open transaction to act as a member of one business. Used where a step must create
 * the business first (sign-up, joining by invitation) and then audit as that person, atomically.
 */
export async function actAs(q: Queryable, ctx: TenantContext): Promise<void> {
  if (!ctx.tenantId) throw new Error("actAs needs a tenantId");
  await q.query("select set_config('app.ctx', $1, true)", [signContext({ t: ctx.tenantId, u: ctx.userId, r: ctx.role })]);
}

/** Nobody signed in: work the platform does for one business, such as a verified Stripe webhook. */
export const SYSTEM_USER_ID = "00000000-0000-0000-0000-000000000000";
/**
 * Runs fn as the system user inside one business, for scheduled jobs and event consumers. RLS still limits rows to
 * that business.
 */
export function withSystem<T>(tenantId: string, fn: (q: Queryable) => Promise<T>): Promise<T> {
  if (!tenantId) throw new Error("withSystem needs a tenantId");
  return run(signContext({ t: tenantId, u: SYSTEM_USER_ID, r: "system" }), fn);
}

/**
 * Switches an open transaction to act as one platform staff member. Only for the step that has just
 * created that person (first super admin setup), so the audit entry is attributed to them atomically.
 */
export async function actAsPlatform(q: Queryable, userId: string): Promise<void> {
  if (!userId) throw new Error("actAsPlatform needs a userId");
  await q.query("select set_config('app.ctx', $1, true)", [signContext({ t: null, u: userId, r: "super_admin" })]);
}
