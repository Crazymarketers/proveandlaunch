/**
 * Console commands that make logins directly (platform email is off, so invitations can't arrive): a business login
 * or a staff login with a temporary password.
 * Split out of commands.ts (review 2026-12-20, finding F-102) so one feature's fix can't disturb the others; every
 * command still checks its permission on the server, runs in one platform transaction and audits in that transaction
 * (./common.ts).
 */
import "server-only";
import { z } from "zod";
import { ASSIGNABLE_ROLES, assertCan, type Actor } from "@/platform/identity";
import { publish } from "@/shared/events/outbox";
import * as Dir from "@/platform/identity";
import * as Logins from "@/platform/identity";
import { staffDomain } from "@/platform/identity";
import { Id, type Meta, Reason, type Result, fail, log, ok, refuse, run, tenant } from "./common";

// ---------- Logins made directly (platform email is off, so invitations can't arrive) ----------

const LOGIN_ROLES = ["owner", ...ASSIGNABLE_ROLES] as const;
const NewLogin = z.object({
  tenantId: Id,
  name: z.string().trim().min(1, "Enter their full name.").max(200),
  login: z.string().max(320),
  role: z.enum(LOGIN_ROLES, { message: "Choose a role from the list." }),
  password: z.string().max(256).optional(),
  reason: Reason,
});

/**
 * Platform staff create a login for anyone in a business, owners included (only the platform assigns owners). An owner the
 * console invited, still waiting, gets their placeholder turned into the login. Temporary password shown once, audited without it.
 */
export async function createBusinessLogin(actor: Actor, meta: Meta, input: z.input<typeof NewLogin>): Promise<Result> {
  assertCan(actor, "business.manage_all");
  const parsed = NewLogin.safeParse(input);
  if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Check the details and try again.");
  const p = parsed.data;
  const login = Logins.parseLogin(p.login);
  if (!login) return fail("Enter a work email, or a username of 3 to 40 letters, numbers, dots or dashes.");
  if (p.role === "owner" && login.kind !== "email") return fail("An owner needs a work email: receipts and billing go there.");
  const pw = await Logins.prepareTempPassword(p.password);
  if (!pw.ok) return fail(pw.error);
  return run(actor, "business.manage_all", async (q) => {
    const t = await tenant(q, p.tenantId);
    if (t.status === "deleted" || t.delete_after) refuse("That business is being deleted. Restore it first.");
    let id = await Logins.claimInvitedLogin(q, { tenantId: t.id, role: p.role, name: p.name, login, hash: pw.hash });
    if (!id) {
      // One owner per business: hand it over with "Change owner" instead.
      if (p.role === "owner" && (await Dir.listOwners(q, t.id)).length) refuse("This business already has an owner. Create the login with another role, then use Change owner.");
      if (await Logins.loginInUse(q, login)) refuse(login.kind === "email" ? "That email already has an account. Use a different one." : "That username is taken. Try another, like adding a number.");
      if (login.kind === "email") await Logins.closeInvitations(q, t.id, login.value);
      if ((await Dir.seatsTaken(q, t.id)) >= t.seats) refuse(`All ${t.seats} seats are used. Add seats on the Plan & seats tab first.`);
      id = await Logins.insertLogin(q, { tenantId: t.id, role: p.role, name: p.name, login, hash: pw.hash });
    } else {
      await Logins.closeInvitations(q, t.id, login.value);
    }
    await log(q, meta, { action: "team.login_created", tenantId: t.id, reason: p.reason, field: "Role", after: p.role, targetType: "user", targetId: id,
      label: `Login created for ${p.name} (${login.kind}, temporary password${pw.generated ? " generated" : " set by platform staff"})` });
    await publish(q, { type: "user.joined", tenantId: t.id, payload: { userId: id, role: p.role } });
    return ok(`Login created for ${p.name}. They choose their own password when they first sign in.`, { id, login: login.value, ...(pw.generated ? { password: pw.password } : {}) });
  });
}

const NewStaff = z.object({
  name: z.string().trim().min(1, "Enter their full name.").max(200),
  email: z.string().trim().toLowerCase().max(320),
  password: z.string().max(256).optional(),
  reason: Reason,
});

/**
 * Another platform staff member (super admin). Staff email only; they set up two-step sign-in, then their own password.
 * Full admins only (platform.staff.manage, finding S-273): a new account starts as a full admin, so anyone else making
 * one could give themselves every permission. The database refuses it too (identity.guard_new_staff, migration 0098).
 */
export async function createStaffLogin(actor: Actor, meta: Meta, input: z.input<typeof NewStaff>): Promise<Result> {
  assertCan(actor, "platform.staff.manage");
  const parsed = NewStaff.safeParse(input);
  if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Check the details and try again.");
  const p = parsed.data;
  const domain = staffDomain();
  const login = Logins.parseLogin(p.email);
  if (!login || login.kind !== "email" || !login.value.endsWith("@" + domain)) return fail(`Enter their staff email, like name@${domain}.`);
  const pw = await Logins.prepareTempPassword(p.password);
  if (!pw.ok) return fail(pw.error);
  return run(actor, "platform.staff.manage", async (q) => {
    if (await Logins.loginInUse(q, login)) refuse("That email already has an account. Use a different one.");
    const id = await Logins.insertLogin(q, { tenantId: null, role: "super_admin", name: p.name, login, hash: pw.hash });
    await log(q, meta, { action: "platform.staff_created", reason: p.reason, field: "Role", after: "Platform staff", targetType: "user", targetId: id,
      label: `Platform staff login created for ${p.name} (temporary password${pw.generated ? " generated" : " set by platform staff"})` });
    return ok(`Login created for ${p.name}. They set up two-step sign-in, then choose their own password.`, { id, login: login.value, ...(pw.generated ? { password: pw.password } : {}) });
  });
}
