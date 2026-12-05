/**
 * Sign-in throttling and lockout, stored in the database so it holds across Workers instances.
 */

import { withAnonymous } from "@/shared/db/tenant";

/**
 * Sign-in limits. Wrong passwords for an email lock that email only for the address they came from (maxPerPair), so
 * someone who knows an email can't keep its owner out (ASVS 2.2.1 soft lockout). Spraying is stopped per address
 * (maxPerIp), and a spread-out attack on one account from many addresses still locks it everywhere (maxPerEmail).
 */
export const LOCK = { maxPerPair: 5, maxPerEmail: 50, maxPerIp: 20, windowMinutes: 15, lockMinutes: 15 } as const;

/** Lockout check backed by identity.login_attempts (shared across all app instances). */
export async function checkLock(email: string, ip: string): Promise<{ locked: boolean; until?: Date }> {
  const since = new Date(Date.now() - LOCK.windowMinutes * 60_000);
  const r = await withAnonymous((q) =>
    q.query<{ by_email: number; by_ip: number; by_pair: number; last_failure: Date | null; last_pair_failure: Date | null }>(
      "select * from identity.recent_failures_by_pair($1, $2, $3)",
      [email, ip, since],
    ),
  );
  const { by_email, by_ip, by_pair, last_failure, last_pair_failure } = r.rows[0];
  if (by_pair >= LOCK.maxPerPair || by_email >= LOCK.maxPerEmail || by_ip >= LOCK.maxPerIp) {
    const last = by_pair >= LOCK.maxPerPair ? last_pair_failure : last_failure;
    const from = last ? new Date(last) : new Date();
    return { locked: true, until: new Date(from.getTime() + LOCK.lockMinutes * 60_000) };
  }
  return { locked: false };
}

/** Records one sign-in attempt for the email and IP pair (counts toward the lockout). */
export async function recordAttempt(email: string, ip: string, success: boolean) {
  await withAnonymous((q) => q.query("select identity.record_login_attempt($1, $2, $3)", [email, ip, success]));
}
