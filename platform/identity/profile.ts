/**
 * My profile (handoff screen 3.16): each person's own details, working hours, email signature, notification choices,
 * password and signed-in devices. Everything here is about the signed-in person only: the database lets nobody else
 * read or change their profile row (own_profile), and every function takes the actor from the session.
 */

import "server-only";
import { z } from "zod";
import type { Queryable } from "@/shared/db/client";
import { withTenant } from "@/shared/db/tenant";
import { audit } from "@/shared/security/audit";
import { hashToken } from "@/shared/security/crypto";
import { assertCan, roleLabel, type Actor } from "./permissions";
import { hashPassword, validateNewPassword, verifyPassword } from "./passwords";
import { checkLock, recordAttempt } from "@/shared/security/rate-limit";

/** What a person can be told about, and how. */
export const NOTIFY_TOPICS = [["work", "Work assigned to me"], ["approvals", "Approvals and decisions"], ["replies", "Replies from leads and customers"], ["reminders", "My reminders"]] as const;
/** Ways a person can be notified. */
export const NOTIFY_CHANNELS = [["app", "In app"], ["email", "Email"], ["text", "Text"]] as const;
/** One notification topic. */
export type NotifyTopic = (typeof NOTIFY_TOPICS)[number][0];
/** One notification channel. */
export type NotifyChannel = (typeof NOTIFY_CHANNELS)[number][0];
/** A person's notification choices, topic by channel. */
export type Notify = Record<NotifyTopic, Record<NotifyChannel, boolean>>;
/** Defaults as drawn: in app for everything, email for work and approvals, text for reminders only. */
export const DEFAULT_NOTIFY: Notify = {
  work: { app: true, email: true, text: false }, approvals: { app: true, email: true, text: false },
  replies: { app: true, email: false, text: false }, reminders: { app: true, email: false, text: true },
};

/** A signed-in device, without its address or token. */
export type Device = { label: string; lastSeen: Date; current: boolean };
/** The profile page. */
export type MyProfile = {
  name: string; email: string | null; role: string; jobTitle: string; phone: string; timeZone: string; workStart: string; workEnd: string; signature: string;
  notify: Notify; mfa: boolean; devices: Device[];
};

type Ctx = { q: Queryable; actor: Actor & { tenantId: string } };
const asMe = <T>(actor: Actor, fn: (c: Ctx) => Promise<T>): Promise<T> => {
  assertCan(actor, "business.read_own", { tenantId: actor.tenantId });
  const a = actor as Actor & { tenantId: string };
  return withTenant({ tenantId: a.tenantId, userId: a.userId, role: a.role as Exclude<Actor["role"], "super_admin"> }, (q) => fn({ q, actor: a }));
};

/** "Chrome on Mac", "Safari on iPhone"… from a user agent; never the address. */
export function deviceLabel(ua: string | null): string {
  const s = ua ?? "";
  const browser = /Edg\//.test(s) ? "Edge" : /Firefox\//.test(s) ? "Firefox" : /Chrome\//.test(s) ? "Chrome" : /Safari\//.test(s) ? "Safari" : "A browser";
  const os = /iPhone/.test(s) ? "iPhone" : /iPad/.test(s) ? "iPad" : /Android/.test(s) ? "Android" : /Mac OS X/.test(s) ? "Mac" : /Windows/.test(s) ? "Windows" : /Linux/.test(s) ? "Linux" : "";
  return os ? `${browser} on ${os}` : browser;
}

const hhmm = (t: string) => t.slice(0, 5);
const mergeNotify = (raw: unknown): Notify => {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, Record<string, unknown>>;
  const out = structuredClone(DEFAULT_NOTIFY);
  for (const [t] of NOTIFY_TOPICS) for (const [ch] of NOTIFY_CHANNELS) if (typeof r[t]?.[ch] === "boolean") out[t][ch] = r[t][ch] as boolean;
  return out;
};

/** The signed-in person's profile. `sessionToken` marks which device is this one. */
export function myProfile(actor: Actor, sessionToken?: string): Promise<MyProfile> {
  return asMe(actor, async ({ q, actor: a }) => {
    const u = (await q.query<{ name: string; email: string; role: string; mfa_enabled: boolean }>("select name, email, role, mfa_enabled from identity.users where id = $1", [a.userId])).rows[0];
    const p = (await q.query<{ job_title: string; phone: string; time_zone: string; work_start: string; work_end: string; signature: string; notify: unknown }>(
      "select job_title, phone, time_zone, work_start::text, work_end::text, signature, notify from identity.user_profiles where user_id = $1", [a.userId])).rows[0];
    const current = sessionToken ? hashToken(sessionToken) : null;
    const devices = (await q.query<{ user_agent: string | null; last_seen_at: Date; token_hash: string }>(
      "select user_agent, last_seen_at, token_hash from identity.sessions where user_id = $1 and revoked_at is null and expires_at > now() order by last_seen_at desc limit 10", [a.userId])).rows
      .map((s) => ({ label: deviceLabel(s.user_agent), lastSeen: s.last_seen_at, current: s.token_hash === current }));
    return {
      name: u.name, email: u.email.endsWith("@no-email.invalid") ? null : u.email, role: roleLabel(u.role), jobTitle: p?.job_title ?? "", phone: p?.phone ?? "",
      timeZone: p?.time_zone ?? "UTC", workStart: hhmm(p?.work_start ?? "09:00"), workEnd: hhmm(p?.work_end ?? "17:00"), signature: p?.signature ?? "",
      notify: mergeNotify(p?.notify), mfa: u.mfa_enabled, devices,
    };
  });
}

const zones = (): string[] => { try { return Intl.supportedValuesOf("timeZone"); } catch { return ["UTC"]; } };
const Time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use a time like 09:00.");
const Save = z.object({
  name: z.string().trim().min(1, "Enter your name.").max(80, "Keep your name under 80 characters."),
  jobTitle: z.string().trim().max(80, "Keep the job title under 80 characters."),
  phone: z.string().trim().max(30, "That phone number is too long.").refine((v) => !v || /^\+?[0-9 ().-]{6,30}$/.test(v), "Use digits, spaces and an optional + at the start."),
  timeZone: z.string().refine((v) => v === "UTC" || zones().includes(v), "Pick a time zone from the list."),
  workStart: Time, workEnd: Time,
  signature: z.string().max(600, "Keep the signature under 600 characters."),
  notify: z.record(z.string(), z.record(z.string(), z.boolean())).optional(),
}).refine((v) => v.workEnd > v.workStart, { message: "Working hours must end after they start.", path: ["workEnd"] });

/** Saves the person's own details. Audited. Returns a field and message when something is wrong. */
export async function saveMyProfile(actor: Actor, meta: { ip: string; userAgent: string }, input: unknown): Promise<{ ok: true } | { ok: false; error: string; field?: string }> {
  const r = Save.safeParse(input);
  if (!r.success) { const i = r.error.issues[0]; return { ok: false, error: i.message, field: typeof i.path[0] === "string" ? i.path[0] : undefined }; }
  const v = r.data;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(v.name + v.jobTitle + v.signature)) return { ok: false, error: "Remove the characters that can’t be saved." };
  return asMe(actor, async ({ q, actor: a }) => {
    await q.query("update identity.users set name = $2 where id = $1", [a.userId, v.name]);
    await q.query(`insert into identity.user_profiles(user_id, tenant_id, job_title, phone, time_zone, work_start, work_end, signature, notify)
      values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
      on conflict (user_id) do update set job_title = excluded.job_title, phone = excluded.phone, time_zone = excluded.time_zone, work_start = excluded.work_start,
        work_end = excluded.work_end, signature = excluded.signature, notify = excluded.notify, updated_at = now()`,
      [a.userId, a.tenantId, v.jobTitle, v.phone, v.timeZone, v.workStart, v.workEnd, v.signature.trim(), JSON.stringify(mergeNotify(v.notify))]);
    await audit(q, { action: "profile.updated", targetType: "user", targetId: a.userId, ip: meta.ip, userAgent: meta.userAgent, metadata: { label: "Updated their own profile" } });
    return { ok: true as const };
  });
}

/**
 * Changes the person's password: the current one must match, the new one passes the usual checks (length, breach list),
 * and every other device is signed out. Audited; the password never leaves this function.
 */
export async function changeMyPassword(actor: Actor, meta: { ip: string; userAgent: string }, input: { current: unknown; next: unknown }, sessionToken?: string)
  : Promise<{ ok: true } | { ok: false; error: string; field: "current" | "next" }> {
  const current = String(input?.current ?? ""), next = String(input?.next ?? "");
  if (!current || current.length > 256) return { ok: false, error: "Enter your current password.", field: "current" };
  if (next === current) return { ok: false, error: "Choose a password you haven’t used here.", field: "next" };
  const problems = await validateNewPassword(next);
  if (problems.length) return { ok: false, error: problems[0].endsWith(".") ? problems[0] : `${problems[0]}.`, field: "next" };
  // Wrong current-password guesses count like sign-in failures (security review L3), under a key of their own so they
  // never lock the person's sign-in. The address-wide limit still applies.
  const guessKey = `profile-password:${actor.userId}`;
  const lock = await checkLock(guessKey, meta.ip);
  if (lock.locked) return { ok: false, error: "Too many wrong passwords. Wait 15 minutes, then try again.", field: "current" };
  const hash = await hashPassword(next);
  const r = await asMe(actor, async ({ q, actor: a }) => {
    const u = (await q.query<{ password_hash: string }>("select password_hash from identity.users where id = $1 for update", [a.userId])).rows[0];
    if (!u || !(await verifyPassword(u.password_hash, current))) return { ok: false as const, error: "That isn’t your current password.", field: "current" as const };
    await q.query("update identity.users set password_hash = $2 where id = $1", [a.userId, hash]);
    await revokeOthers(q, a.userId, sessionToken);
    await audit(q, { action: "auth.password_changed", targetType: "user", targetId: a.userId, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { field: "Password", before: "—", after: "Changed", label: "Changed their own password; other devices signed out" } });
    return { ok: true as const };
  });
  await recordAttempt(guessKey, meta.ip, r.ok);
  return r;
}

async function revokeOthers(q: Queryable, userId: string, sessionToken?: string): Promise<number> {
  const keep = sessionToken ? hashToken(sessionToken) : "";
  return (await q.query("update identity.sessions set revoked_at = now() where user_id = $1 and revoked_at is null and token_hash <> $2", [userId, keep])).rowCount ?? 0;
}

/** Signs the person out on every other device, keeping this one. Audited. */
export function signOutOtherDevices(actor: Actor, meta: { ip: string; userAgent: string }, sessionToken?: string): Promise<{ ended: number }> {
  return asMe(actor, async ({ q, actor: a }) => {
    const ended = await revokeOthers(q, a.userId, sessionToken);
    await audit(q, { action: "auth.signed_out_elsewhere", targetType: "user", targetId: a.userId, ip: meta.ip, userAgent: meta.userAgent,
      metadata: { label: `Signed out ${ended} other device${ended === 1 ? "" : "s"}` } });
    return { ended };
  });
}

/** The person's email signature, for the one-to-one emails they send from their own mailbox (sales email). */
export async function mySignature(q: Queryable): Promise<string> {
  return (await q.query<{ signature: string }>("select signature from identity.user_profiles where user_id = app.current_user_id()")).rows[0]?.signature ?? "";
}
