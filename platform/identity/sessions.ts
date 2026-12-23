/**
 * Server-side sessions: random tokens in an httpOnly cookie, stored hashed, with an absolute and an idle timeout.
 */

import "server-only";
import type { Queryable } from "@/shared/db/client";
import { withAnonymous } from "@/shared/db/tenant";
import { hashToken, newToken } from "@/shared/security/crypto";
import type { Role } from "./permissions";
import { readProducts, type Products } from "./entitlements";
import { readServices, type Service } from "./services";
import { jobsOf } from "./jobs";
// The request guard picks the job a request acts in from the session's jobs.
export { actingRole } from "./jobs";
import { readPartsOff } from "./parts";

/**
 * Session limits (8 hours absolute, 30 minutes idle) and the cookie name. The idle figure is only the fallback: the
 * super admin sets the real ones and an owner can set their business's (migration 0098), and session_lookup returns
 * the one that applies.
 */
export const SESSION = { absoluteHours: 8, idleMinutes: 30, pendingMinutes: 10, cookie: "__Host-mf_session" } as const;
/** Roles that must pass MFA before they get a session (brief: super admin and owners). */
export const MFA_REQUIRED: readonly Role[] = ["super_admin", "owner"];

/** The signed-in user a session resolves to. */
export type SessionUser = {
  sessionId: string; userId: string; tenantId: string | null; role: Role; name: string; email: string;
  /** The business's product switches (null for platform staff, who have no business). */
  products: Products | null;
  /** The services the owner gave this person (migration 0090). Null means no limit: always so for owners and staff. */
  services: readonly Service[] | null;
  /** Every role the person holds, main one first (./jobs, migration 0125). */
  jobs: readonly Role[];
  /** Parts switched off for this person by anyone above them (migration 0125); null for platform staff. */
  partsOff: readonly string[] | null;
  /** Parts not released yet, for the greyed "Soon" entries an owner sees; null for platform staff. */
  partsSoon: readonly string[] | null;
  /** Platform staff: the permissions their staff role gives (null = full admin, and always null for business people). */
  staffPerms: readonly string[] | null;
  /** Platform staff: their role's level (null = full admin). */
  staffLevel: 1 | 2 | null;
};

/** Starts a session and returns its token (to set as the cookie). A pending session only allows finishing MFA. */
export async function createSession(
  userId: string,
  meta: { ip: string; userAgent: string; mfaPassed: boolean; pending?: boolean },
): Promise<{ token: string; expiresAt: Date }> {
  const token = newToken();
  const ms = meta.pending ? SESSION.pendingMinutes * 60_000 : SESSION.absoluteHours * 3_600_000;
  const expiresAt = new Date(Date.now() + ms);
  await withAnonymous((q) =>
    q.query("select identity.create_session($1, $2, $3, $4, $5, $6)", [
      userId, hashToken(token), meta.mfaPassed, meta.ip, meta.userAgent.slice(0, 400), expiresAt,
    ]),
  );
  return { token, expiresAt };
}

type Row = {
  session_id: string; user_id: string; tenant_id: string | null; role: Role; name: string; email: string;
  mfa_passed: boolean; expires_at: Date; last_seen_at: Date; revoked_at: Date | null;
  user_status: string; tenant_status: string | null; mfa_enabled: boolean;
  /** A temporary password still stands: only the change-password step accepts this session. */
  must_change_password: boolean;
  /** The business's product switches (migration 0068); null for platform staff. */
  products: unknown;
  /** The person's services (migration 0090); null when the owner hasn't limited them. */
  services: unknown;
  /** Minutes idle before this person is signed out (migration 0098): staff figure, owner's choice or the default. */
  idle_minutes: number | null;
  /** The staff role's permissions and level (migration 0098); null for full admins and business people. */
  staff_perms: string[] | null;
  staff_level: number | null;
  /** Parts off for this person and parts still to come (migration 0125); null for platform staff. */
  parts_off: unknown;
  parts_soon: unknown;
  /** Other roles the owner switched on for this person (migration 0125). */
  also_roles: unknown;
};

/** Raw row for a token, with no validity checks. Used by the MFA step on pending tokens. */
export async function lookupToken(token: string): Promise<Row | null> {
  const r = await withAnonymous((q) => q.query<Row>("select * from identity.session_lookup($1)", [hashToken(token)]));
  return r.rows[0] ?? null;
}

/** Whether a session row is still valid: not revoked, not expired, not idle too long. */
export function isLive(s: Row, now = Date.now()): boolean {
  if (s.revoked_at) return false;
  if (new Date(s.expires_at).getTime() <= now) return false;
  const idle = s.idle_minutes ?? SESSION.idleMinutes;
  if (new Date(s.last_seen_at).getTime() < now - idle * 60_000) return false;
  return true;
}

/**
 * The idle timer is refreshed at most once a minute, not on every request: a write per page view costs a round trip and
 * a row update for nothing. The idle timeout (at least 5 minutes) is then exact to within a minute.
 */
export const TOUCH_EVERY_MS = 60_000;
/** Whether this session's idle timer is old enough to refresh now. */
export function touchDue(s: Pick<Row, "last_seen_at">, now = Date.now()): boolean {
  return new Date(s.last_seen_at).getTime() <= now - TOUCH_EVERY_MS;
}
/** Live, active person and business, MFA passed where needed, no temporary password left to change. */
function usable(s: Row): boolean {
  if (!isLive(s)) return false;
  if (s.user_status !== "active") return false;
  if (s.role !== "super_admin" && s.tenant_status !== "active") return false;
  if ((MFA_REQUIRED.includes(s.role) || s.mfa_enabled) && !s.mfa_passed) return false;
  return !s.must_change_password;
}

/** Resolves a session token to the signed-in user, refreshing its idle timer. Null when missing or no longer live. */
export async function getSession(token: string | undefined | null): Promise<SessionUser | null> {
  if (!token || token.length > 200) return null;
  // One transaction for the lookup and (when due) the idle-timer refresh: every page and action starts here.
  const s = await withAnonymous(async (q) => {
    const row = (await q.query<Row>("select * from identity.session_lookup($1)", [hashToken(token)])).rows[0] ?? null;
    if (!row || !usable(row)) return null;
    if (touchDue(row)) await q.query("select identity.touch_session($1)", [row.session_id]);
    return row;
  });
  if (!s) return null;
  return { sessionId: s.session_id, userId: s.user_id, tenantId: s.tenant_id, role: s.role, name: s.name, email: s.email,
    products: s.tenant_id ? readProducts(s.products) : null,
    // Owners always have everything their business has (the database refuses a list on them; this ignores a stale one
    // left from before someone was made owner).
    services: s.tenant_id && s.role !== "owner" ? readServices(s.services) : null,
    jobs: jobsOf(s.role, s.also_roles),
    partsOff: s.tenant_id ? readPartsOff(s.parts_off) : null,
    partsSoon: s.tenant_id ? readPartsOff(s.parts_soon) : null,
    // A staff role only ever limits staff (the database refuses one on anyone else); repeated here for safety.
    staffPerms: s.role === "super_admin" && s.staff_perms ? s.staff_perms : null,
    staffLevel: s.role === "super_admin" && (s.staff_level === 1 || s.staff_level === 2) ? s.staff_level : null };
}

/** Ends one session (sign-out). */
export async function revokeSession(token: string): Promise<void> {
  await withAnonymous((q) => q.query("select identity.revoke_session_by_hash($1)", [hashToken(token)]));
}

/** Signs a person out everywhere. Pass the caller's transaction so the sign-out and its audit entry commit together. */
export async function revokeAllSessions(userId: string, tx?: Queryable): Promise<void> {
  if (tx) { await tx.query("select identity.revoke_all_sessions($1)", [userId]); return; }
  await withAnonymous((q) => q.query("select identity.revoke_all_sessions($1)", [userId]));
}
