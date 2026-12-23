/**
 * First-run setup: creates the platform's first super admin, once, with the `SETUP_TOKEN` env secret. Closed as soon
 * as an admin exists or the token is unset; wrong tokens are throttled like sign-in attempts.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { actAsPlatform, withAnonymous } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import { checkLock, recordAttempt } from "@/shared/security/rate-limit";
import { hashPassword, validateNewPassword } from "./passwords";

/**
 * Creates the first super admin on a fresh install. It only works while SETUP_TOKEN (32+ characters)
 * is set on the server and no super admin exists yet; after that it is closed for good. The new
 * account sets up two-step sign-in the first time it signs in on the staff sign-in page.
 */
export const SETUP_TOKEN_MIN = 32;
const LOCK_KEY = "first-admin-setup";

/** What the setup form sends. */
export type FirstAdminInput = { token: string; name: string; email: string; password: string };
/** Field errors for the setup form. */
export type FirstAdminErrors = Partial<Record<"token" | "name" | "email" | "password" | "form", string>>;
/** Created, closed (setup no longer available), or field errors. */
export type FirstAdminResult = { ok: true; userId: string } | { ok: false; closed: true } | { ok: false; errors: FirstAdminErrors };

/** The email domain platform staff accounts must use (`STAFF_EMAIL_DOMAIN`). */
export function staffDomain(): string {
  return (process.env.STAFF_EMAIL_DOMAIN ?? "platform.example").toLowerCase();
}

/** Whether first-run setup is switched on (a long enough `SETUP_TOKEN` is set). */
export function setupEnabled(): boolean {
  const t = process.env.SETUP_TOKEN;
  return typeof t === "string" && t.length >= SETUP_TOKEN_MIN;
}

/** Whether a super admin already exists. */
export async function platformHasAdmin(): Promise<boolean> {
  const r = await withAnonymous((q) => q.query<{ has: boolean }>("select identity.platform_has_admin() as has"));
  return r.rows[0].has;
}

function tokenMatches(given: string): boolean {
  const a = createHash("sha256").update(given, "utf8").digest();
  const b = createHash("sha256").update(process.env.SETUP_TOKEN ?? "", "utf8").digest();
  return timingSafeEqual(a, b);
}

/**
 * Creates the first super admin with an audit entry. Refuses when setup is closed, the token is wrong or attempts are
 * locked out.
 */
export async function createFirstAdmin(input: FirstAdminInput, meta: { ip: string; userAgent: string }): Promise<FirstAdminResult> {
  if (!setupEnabled() || (await platformHasAdmin())) return { ok: false, closed: true };

  const lock = await checkLock(LOCK_KEY, meta.ip);
  if (lock.locked) return { ok: false, errors: { form: "Setup is paused for 15 minutes after several wrong setup keys. Try again later." } };
  if (!tokenMatches(String(input.token ?? "").slice(0, 512))) {
    await recordAttempt(LOCK_KEY, meta.ip, false);
    return { ok: false, errors: { token: "That setup key isn’t right. Copy it again from the server settings." } };
  }

  const name = String(input.name ?? "").trim();
  const email = String(input.email ?? "").trim().toLowerCase();
  const password = String(input.password ?? "");
  const domain = staffDomain();
  const errors: FirstAdminErrors = {};
  if (!name || name.length > 120) errors.name = "Enter your name (up to 120 characters).";
  if (!z.string().email().max(320).safeParse(email).success || !email.endsWith("@" + domain)) errors.email = `Enter your staff email, like name@${domain}.`;
  const pwProblems = await validateNewPassword(password);
  if (pwProblems.length) errors.password = pwProblems.join(". ") + ".";
  if (Object.keys(errors).length) return { ok: false, errors };

  const hash = await hashPassword(password);
  const userId = await withAnonymous(async (q) => {
    const r = await q.query<{ id: string | null }>("select identity.create_first_admin($1, $2, $3) as id", [email, name, hash]);
    const id = r.rows[0].id;
    if (!id) return null;
    await actAsPlatform(q, id);
    await audit(q, { action: "platform.first_admin_created", targetType: "user", targetId: id, ip: meta.ip, userAgent: meta.userAgent });
    return id;
  });
  if (!userId) return { ok: false, closed: true };
  await recordAttempt(LOCK_KEY, meta.ip, true);
  return { ok: true, userId };
}
