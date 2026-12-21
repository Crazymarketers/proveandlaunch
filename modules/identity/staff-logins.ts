/**
 * Logins created directly by an owner or super admin (no email needed): an email or username plus a temporary
 * password that must be changed at first sign-in.
 */

import { randomInt } from "node:crypto";
import type { Queryable } from "@/shared/db/client";
import { okEmail } from "./email-format";
import { hashPassword, validateNewPassword } from "./passwords";
import type { Role } from "./permissions";
import { AccountExists, isAccountClash } from "./errors";

/**
 * Logins made directly by an owner (their own staff) or by platform staff, instead of an emailed invitation. The person gets
 * a temporary password (typed by the creator, or generated and shown once) and must choose their own at first sign-in.
 * Callers check permission and audit; these functions only validate and write, inside the caller's transaction.
 */

/** ASVS 2.3.1: an initial password expires after a short time. Same as an invitation link. */
export const TEMP_PASSWORD_DAYS = 7;
/** Reserved domain (RFC 2606) that can never receive mail: the internal address of a username-only person. */
export const NO_EMAIL_DOMAIN = "no-email.invalid";
const USERNAME = /^[a-z0-9][a-z0-9._-]{2,39}$/;

/** A sign-in name: an email or a username. */
export type Login = { kind: "email" | "username"; value: string };

/** An email (lower-cased) or a username: 3 to 40 letters, numbers, dots, dashes or underscores. */
export function parseLogin(raw: unknown): Login | null {
  const v = String(raw ?? "").trim().toLowerCase();
  if (v.includes("@")) return okEmail(v) && !v.endsWith(".invalid") ? { kind: "email", value: v } : null;
  return USERNAME.test(v) ? { kind: "username", value: v } : null;
}

/** The address stored for a login: the email itself, or the internal address of a username. */
export const storedEmail = (l: Login) => (l.kind === "email" ? l.value : `${l.value}@${NO_EMAIL_DOMAIN}`);
/** Whether a stored address is an internal one (never shown, never mailed). */
export const hasNoEmail = (email: string | null | undefined) => !!email && email.toLowerCase().endsWith("@" + NO_EMAIL_DOMAIN);

const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
/** 16 characters from 31 easy-to-read ones (about 79 bits), grouped like k7mq-2xpf-9tna-4hcz. */
export function generateTempPassword(): string {
  const raw = Array.from({ length: 16 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
  return raw.match(/.{4}/g)!.join("-");
}

/** A checked (or generated) temporary password and its hash, or why it was refused. */
export type TempPassword = { ok: true; password: string; generated: boolean; hash: string } | { ok: false; error: string };

/** Checks the creator's password (or makes one) and hashes it. Run before opening the transaction: hashing is slow. */
export async function prepareTempPassword(given: unknown): Promise<TempPassword> {
  const typed = typeof given === "string" && given.length > 0 ? given : null;
  if (typed !== null) {
    const problems = await validateNewPassword(typed);
    if (problems.length) return { ok: false, error: problems[0].endsWith(".") ? problems[0] : problems[0] + "." };
  }
  const password = typed ?? generateTempPassword();
  return { ok: true, password, generated: typed === null, hash: await hashPassword(password) };
}

/** Taken by anyone on ProveAndLaunch, in any business. Asks the database directly so RLS doesn't hide other businesses. */
export async function loginInUse(q: Queryable, l: Login): Promise<boolean> {
  const r = await q.query<{ t: boolean }>("select identity.login_in_use($1) or identity.login_in_use($2) t", [l.value, storedEmail(l)]);
  return r.rows[0].t;
}

/**
 * Writes the login. Under an owner's context the database also refuses other businesses and owner or staff roles.
 * Throws AccountExists when another account took the same mailbox or username after the caller's loginInUse check.
 */
export async function insertLogin(q: Queryable, i: { tenantId: string | null; role: Role; name: string; login: Login; hash: string }): Promise<string> {
  const r = await q.query<{ id: string }>(
    // email_verified false: nobody proved the typed address is the person's (0067). A reset by email link proves it later.
    `insert into identity.users(tenant_id, email, username, name, role, password_hash, status, must_change_password, temp_password_expires_at, email_verified)
     values ($1, $2, $3, $4, $5, $6, 'active', true, now() + make_interval(days => $7), false) returning id`,
    [i.tenantId, storedEmail(i.login), i.login.kind === "username" ? i.login.value : null, i.name, i.role, i.hash, TEMP_PASSWORD_DAYS])
    .catch((e) => { throw isAccountClash(e) ? new AccountExists() : e; });
  return r.rows[0].id;
}

/**
 * An owner the console invited has a placeholder account waiting for that invitation. Platform staff can turn it into a
 * working login instead. Returns the person's id, or null when there's no such placeholder.
 */
export async function claimInvitedLogin(q: Queryable, i: { tenantId: string; role: Role; name: string; login: Login; hash: string }): Promise<string | null> {
  if (i.login.kind !== "email") return null;
  const r = await q.query<{ id: string }>(
    `update identity.users set name = $4, password_hash = $5, status = 'active', must_change_password = true, temp_password_expires_at = now() + make_interval(days => $6),
       email_verified = false
     where tenant_id = $1 and email = $2::citext and role = $3 and status = 'invited' returning id`,
    [i.tenantId, i.login.value, i.role, i.name, i.hash, TEMP_PASSWORD_DAYS]);
  return r.rows[0]?.id ?? null;
}

/** A login made directly replaces any invitation still waiting for that email in the business. Returns how many closed. */
export async function closeInvitations(q: Queryable, tenantId: string, email: string): Promise<number> {
  return (await q.query("update identity.invitations set accepted_at = now() where tenant_id = $1 and email = lower($2)::citext and accepted_at is null", [tenantId, email])).rowCount ?? 0;
}

/** Gives an existing person a new temporary password (callers end their sessions in the same transaction). */
export async function setTempPassword(q: Queryable, userId: string, hash: string): Promise<void> {
  await q.query(`update identity.users set password_hash = $2, must_change_password = true, failed_attempts = 0, locked_until = null,
    temp_password_expires_at = now() + make_interval(days => $3) where id = $1`, [userId, hash, TEMP_PASSWORD_DAYS]);
}

/** What screens show as someone's login: their username, or their email. */
export async function loginNames(q: Queryable, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const r = await q.query<{ id: string; login: string }>("select id, coalesce(username::text, email::text) login from identity.users where id = any($1::uuid[])", [ids]);
  return new Map(r.rows.map((x) => [x.id, x.login]));
}
