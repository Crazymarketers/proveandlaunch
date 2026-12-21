/**
 * Sign-out time and platform staff roles (BetaSMS spec phase 3b, migration 0098).
 *
 * Sign-out time: the super admin sets how long people may sit idle before they are signed out (one figure for
 * businesses, a shorter one for staff, and the longest an owner may choose); an owner may set their own business's.
 * identity.session_lookup applies it on every request, so a change takes effect on the next page view.
 *
 * Staff roles: a named set of console permissions and a level (1 does the work, 2 may also be the second person on a
 * console credit). Staff with no role are full admins. Only full admins manage roles (platform.staff.manage), never
 * their own, and the database refuses anything else (guard triggers in 0098). Every change needs the person's
 * authenticator code, because it changes who can move money or see businesses.
 *
 * Separate from permissions.ts because these are stored settings with their own reads and writes; can() only reads
 * what the session carries.
 */
import "server-only";
import { z } from "zod";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { audit } from "@/shared/security/audit";
import { assertCan, STAFF_ROLE_PERMS, type Actor, type StaffRolePerm } from "./permissions";
import { confirmMyCode } from "./code-check";

/** Caller's IP and browser, for the audit entry. */
export type Meta = { ip: string; userAgent: string };
/** What a change returns to the screen: a message, or an error and the field it belongs to. */
export type Result<T = undefined> = { ok: true; message: string; data: T } | { ok: false; error: string; field?: string };
const fail = (error: string, field?: string): Result<never> => ({ ok: false, error, ...(field ? { field } : {}) });
const done = <T>(message: string, data: T): Result<T> => ({ ok: true, message, data });
const m4 = (m: Meta) => ({ ip: m.ip.slice(0, 100), userAgent: m.userAgent.slice(0, 400) });
const firstIssue = (e: z.ZodError) => ({ error: e.issues[0]?.message ?? "Check the details and try again.", field: e.issues[0]?.path.join(".") });

// ---------- Sign-out time ----------

/** The platform's sign-out figures, in minutes. */
export type SessionSettings = { idleMinutes: number; staffIdleMinutes: number; businessMaxMinutes: number };

async function readSettings(q: Queryable): Promise<SessionSettings> {
  const r = (await q.query("select idle_minutes, staff_idle_minutes, business_max_minutes from identity.session_settings")).rows[0];
  return { idleMinutes: r.idle_minutes, staffIdleMinutes: r.staff_idle_minutes, businessMaxMinutes: r.business_max_minutes };
}

/** The platform's sign-out figures, for the console. */
export async function sessionSettings(actor: Actor): Promise<SessionSettings> {
  assertCan(actor, "business.manage_all");
  return withPlatform({ userId: actor.userId }, readSettings);
}

const SettingsInput = z.object({
  idleMinutes: z.number().int().min(5, "Choose at least 5 minutes.").max(240, "Choose 240 minutes or less."),
  staffIdleMinutes: z.number().int().min(5, "Choose at least 5 minutes.").max(60, "Staff can open every business, so keep it to 60 minutes or less."),
  businessMaxMinutes: z.number().int().min(5, "Choose at least 5 minutes.").max(480, "Choose 480 minutes (8 hours) or less."),
  code: z.string().optional(),
}).strict().refine((s) => s.businessMaxMinutes >= s.idleMinutes, { message: "The longest an owner may choose must be at least the default.", path: ["businessMaxMinutes"] });

/**
 * Saves the platform's sign-out figures (full or limited staff with business.manage_all). Needs the person's code:
 * a longer time keeps a forgotten session open longer. Owners who chose more than the new longest get the longest.
 */
export async function saveSessionSettings(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  assertCan(actor, "business.manage_all");
  const p = SettingsInput.safeParse(input);
  if (!p.success) { const f = firstIssue(p.error); return fail(f.error, f.field); }
  const c = await confirmMyCode(actor, meta, p.data.code);
  if (!c.ok) return fail(c.error, "code");
  return withPlatform({ userId: actor.userId }, async (q) => {
    const was = await readSettings(q);
    await q.query(`update identity.session_settings set idle_minutes = $1, staff_idle_minutes = $2, business_max_minutes = $3, updated_by = $4, updated_at = now()`,
      [p.data.idleMinutes, p.data.staffIdleMinutes, p.data.businessMaxMinutes, actor.userId]);
    await audit(q, { action: "sessions.settings_changed", targetType: "session_settings", targetId: "1", ...m4(meta),
      metadata: { label: "Sign-out time changed", before: was, after: { idleMinutes: p.data.idleMinutes, staffIdleMinutes: p.data.staffIdleMinutes, businessMaxMinutes: p.data.businessMaxMinutes } } });
    return done("Sign-out time saved. It applies from each person’s next page.", undefined);
  });
}

/** The owner's view: their business's figure (null = the platform default), the default and the longest allowed. */
export type MySignOut = { minutes: number | null; defaultMinutes: number; maxMinutes: number };

/** Reads the business's sign-out time for its settings page (owner). */
export async function mySignOut(actor: Actor): Promise<MySignOut> {
  assertCan(actor, "business.settings", { tenantId: actor.tenantId });
  return withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "owner" }, async (q) => {
    const s = await readSettings(q);
    const t = (await q.query<{ idle_minutes: number | null }>("select idle_minutes from identity.tenants where id = app.current_tenant()")).rows[0];
    return { minutes: t?.idle_minutes ?? null, defaultMinutes: s.idleMinutes, maxMinutes: s.businessMaxMinutes };
  });
}

/**
 * Sets how long the business's people may sit idle before they are signed out (owner only). Null goes back to the
 * platform default. A shorter time is safer, so only a longer one asks for the owner's code.
 */
export async function setMySignOut(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  assertCan(actor, "business.settings", { tenantId: actor.tenantId });
  const p = z.object({ minutes: z.number().int().min(5, "Choose at least 5 minutes.").max(480).nullable(), code: z.string().optional() }).strict().safeParse(input);
  if (!p.success) { const f = firstIssue(p.error); return fail(f.error, "minutes"); }
  const now = await mySignOut(actor);
  if (p.data.minutes !== null && p.data.minutes > now.maxMinutes) return fail(`Choose ${now.maxMinutes} minutes or less.`, "minutes");
  const effective = (v: number | null) => v ?? now.defaultMinutes;
  if (effective(p.data.minutes) > effective(now.minutes)) {
    const c = await confirmMyCode(actor, meta, p.data.code);
    if (!c.ok) return fail(c.error, "code");
  }
  return withTenant({ tenantId: actor.tenantId!, userId: actor.userId, role: actor.role as "owner" }, async (q) => {
    await q.query("update identity.tenants set idle_minutes = $1 where id = app.current_tenant()", [p.data.minutes]);
    await audit(q, { action: "sessions.business_time_changed", targetType: "tenant", targetId: actor.tenantId!, ...m4(meta),
      metadata: { label: "Sign-out time changed", before: now.minutes, after: p.data.minutes } });
    return done(p.data.minutes === null ? `Back to the standard ${now.defaultMinutes} minutes.` : `Your team is signed out after ${p.data.minutes} idle minutes.`, undefined);
  });
}

// ---------- Staff roles ----------

/** Plain names for the console permissions a staff role can hold. */
export const STAFF_PERM_LABELS: Record<StaffRolePerm, string> = {
  "platform.console": "Open the console",
  "business.manage_all": "Businesses, credits, wallet and resellers",
  "integrations.manage": "Partners and keys",
  "plans.manage": "Plans and prices",
  "audit.read_all": "Audit log",
  "privacy.manage": "Privacy requests",
  "platform.research": "Research engines",
  "platform.agents": "AI agents",
  "platform.sms.manage": "SMS gateway",
  "platform.security": "Security alerts, incidents and the problem list",
};

/** One staff role. */
export type StaffRole = { id: string; name: string; perms: StaffRolePerm[]; level: 1 | 2; members: number };
/** One staff account and its role (null = full admin). */
export type StaffMember = { userId: string; name: string; email: string; status: string; roleId: string | null; isMe: boolean };

/** Roles and staff accounts, for the console's Staff roles page (full admins only). */
export async function staffRoles(actor: Actor): Promise<{ roles: StaffRole[]; staff: StaffMember[] }> {
  assertCan(actor, "platform.staff.manage");
  return withPlatform({ userId: actor.userId }, async (q) => {
    const roles = (await q.query(`select r.id::text, r.name, r.perms, r.level, (select count(*)::int from identity.users u where u.staff_role_id = r.id) members
      from identity.staff_roles r order by lower(r.name)`)).rows.map((r) => ({ id: r.id, name: r.name, perms: r.perms, level: r.level, members: r.members }));
    const staff = (await q.query(`select id::text, name, email::text, status, staff_role_id::text from identity.users where role = 'super_admin' order by name limit 500`)).rows
      .map((r) => ({ userId: r.id, name: r.name, email: r.email, status: r.status, roleId: r.staff_role_id, isMe: r.id === actor.userId }));
    return { roles, staff };
  });
}

const RoleInput = z.object({
  id: z.string().uuid().optional(),
  name: z.string().trim().min(2, "Give the role a name, like Support level 1.").max(60, "Keep the name under 60 characters."),
  perms: z.array(z.enum(STAFF_ROLE_PERMS)).max(STAFF_ROLE_PERMS.length),
  level: z.union([z.literal(1), z.literal(2)]),
  code: z.string().optional(),
}).strict();

/** Makes or changes a staff role (full admins, with their code). Opening the console is always on the list. */
export async function saveStaffRole(actor: Actor, meta: Meta, input: unknown): Promise<Result<{ id: string }>> {
  assertCan(actor, "platform.staff.manage");
  const p = RoleInput.safeParse(input);
  if (!p.success) { const f = firstIssue(p.error); return fail(f.error, f.field); }
  const c = await confirmMyCode(actor, meta, p.data.code);
  if (!c.ok) return fail(c.error, "code");
  const perms = [...new Set<StaffRolePerm>(["platform.console", ...p.data.perms])];
  return withPlatform({ userId: actor.userId }, async (q) => {
    const clash = (await q.query("select 1 from identity.staff_roles where lower(name) = lower($1) and id is distinct from $2::uuid", [p.data.name, p.data.id ?? null])).rowCount;
    if (clash) return fail("A role with that name already exists. Choose another name.", "name");
    let id = p.data.id;
    let before: unknown = null;
    if (id) {
      const was = (await q.query("select name, perms, level from identity.staff_roles where id = $1 for update", [id])).rows[0];
      if (!was) return fail("That role no longer exists.");
      before = was;
      await q.query("update identity.staff_roles set name = $2, perms = $3, level = $4, updated_at = now() where id = $1", [id, p.data.name, perms, p.data.level]);
    } else {
      id = (await q.query<{ id: string }>("insert into identity.staff_roles(name, perms, level, created_by) values ($1,$2,$3,$4) returning id::text",
        [p.data.name, perms, p.data.level, actor.userId])).rows[0].id;
    }
    await audit(q, { action: p.data.id ? "staff_role.changed" : "staff_role.created", targetType: "staff_role", targetId: id, ...m4(meta),
      metadata: { label: p.data.id ? "Staff role changed" : "Staff role made", before, after: { name: p.data.name, perms, level: p.data.level } } });
    return done(p.data.id ? "Role saved. It applies from each person’s next page." : "Role made", { id: id! });
  });
}

/** Removes a staff role nobody holds (full admins, with their code). */
export async function deleteStaffRole(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  assertCan(actor, "platform.staff.manage");
  const p = z.object({ id: z.string().uuid(), code: z.string().optional() }).strict().safeParse(input);
  if (!p.success) return fail("That role no longer exists.");
  const c = await confirmMyCode(actor, meta, p.data.code);
  if (!c.ok) return fail(c.error, "code");
  return withPlatform({ userId: actor.userId }, async (q) => {
    const held = (await q.query("select count(*)::int n from identity.users where staff_role_id = $1", [p.data.id])).rows[0].n;
    if (held) return fail(`${held} staff ${held === 1 ? "member holds" : "members hold"} this role. Give them another role first.`);
    const r = await q.query<{ name: string }>("delete from identity.staff_roles where id = $1 returning name", [p.data.id]);
    if (!r.rowCount) return fail("That role no longer exists.");
    await audit(q, { action: "staff_role.removed", targetType: "staff_role", targetId: p.data.id, ...m4(meta), metadata: { label: "Staff role removed", name: r.rows[0].name } });
    return done("Role removed", undefined);
  });
}

/**
 * Gives a staff member a role, or makes them a full admin again (roleId null). Full admins only, never for
 * themselves (the database refuses that too), and the last full admin can't be limited, so the console is never left
 * with nobody who can manage staff.
 */
export async function setStaffRole(actor: Actor, meta: Meta, input: unknown): Promise<Result> {
  assertCan(actor, "platform.staff.manage");
  const p = z.object({ userId: z.string().uuid(), roleId: z.string().uuid().nullable(), code: z.string().optional() }).strict().safeParse(input);
  if (!p.success) return fail("Choose a staff member and a role.");
  if (p.data.userId === actor.userId) return fail("You can’t change your own role. Ask another full admin.");
  const c = await confirmMyCode(actor, meta, p.data.code);
  if (!c.ok) return fail(c.error, "code");
  return withPlatform({ userId: actor.userId }, async (q) => {
    const u = (await q.query<{ staff_role_id: string | null; name: string }>(
      "select staff_role_id::text, name from identity.users where id = $1 and role = 'super_admin' for update", [p.data.userId])).rows[0];
    if (!u) return fail("That staff member no longer exists.");
    if (u.staff_role_id === p.data.roleId) return done("No change", undefined);
    if (p.data.roleId) {
      if (!(await q.query("select 1 from identity.staff_roles where id = $1", [p.data.roleId])).rowCount) return fail("That role no longer exists.", "roleId");
      // Lock the full admins, so two admins limiting each other at once can't leave none.
      const admins = (await q.query("select id from identity.users where role = 'super_admin' and status = 'active' and staff_role_id is null for update")).rows.length;
      if (u.staff_role_id === null && admins <= 1) return fail("Keep at least one full admin. Make someone else a full admin first.");
    }
    await q.query("update identity.users set staff_role_id = $2 where id = $1", [p.data.userId, p.data.roleId]);
    await audit(q, { action: "staff_role.given", targetType: "user", targetId: p.data.userId, ...m4(meta),
      metadata: { label: p.data.roleId ? "Staff role given" : "Made a full admin", before: u.staff_role_id, after: p.data.roleId } });
    return done(p.data.roleId ? `${u.name} now has that role. It applies from their next page.` : `${u.name} is a full admin again.`, undefined);
  });
}
