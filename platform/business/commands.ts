/** Commands an owner runs on their own business. Each one checks permission on the server and audits in the same transaction. */
import "server-only";
import * as AiCap from "@/platform/billing";
import { z } from "zod";
import { ASSIGNABLE_ROLES, assertCan, canAssignRole, roleLabel, type Actor, type Permission } from "@/platform/identity";
import { SERVICES, SERVICE_INFO, serviceList, type AssignableRole, type Service } from "@/platform/identity";
import { alsoRolesFor, departmentFor, PartList, sells, servicesForJobs, keepHiddenOff, partList, partsForRole, tidyPartsOff } from "@/platform/identity";
import { withTenant } from "@/shared/db/tenant";
import type { Queryable } from "@/shared/db/client";
import { audit, countMine } from "@/shared/security/audit";
import { publish } from "@/shared/events/outbox";
import { hashToken, newToken } from "@/shared/security/crypto";
import { num } from "@/shared/format";
import { revokeAllSessions } from "@/platform/identity";
import { INVITE_DAYS, mailInvitation } from "@/platform/identity/accounts";
import { requestPasswordReset } from "@/platform/identity/accounts";
import { okEmail } from "@/platform/identity/accounts";
import { AccountExists } from "@/platform/identity";
import * as Dir from "@/platform/identity";
import * as Logins from "@/platform/identity";
import * as Billing from "@/platform/billing";
import * as Pay from "@/platform/billing";
import { assertWritable, ReadOnlyAccount } from "@/platform/billing";
import { priceBook } from "@/platform/admin";
import { exportBook, reassignOpenLeads } from "@/products/launch/sales";
import { getBranding, saveBranding } from "./settings";
import { activity } from "./overview";
import * as WL from "./white-label";
import { PRODUCTS, PRODUCT_INFO, smsHome, type Product } from "@/platform/identity";
import { CREDIT_PACKS, INDUSTRIES, KEEP_RECORDINGS, SIGN_OUT_AFTER } from "./options";

/** Who made the request (client address and browser), copied onto every audit entry. */
export type Meta = { ip: string; userAgent: string };
/** What every owner command returns: a message (and data), or an error with the field it belongs to. */
export type Result = { ok: true; message: string; data?: Record<string, unknown> } | { ok: false; error: string; field?: string };
const ok = (message: string, data?: Record<string, unknown>): Result => ({ ok: true, message, data });

class UserError extends Error { constructor(msg: string, public field?: string) { super(msg); } }
const refuse = (msg: string, field?: string): never => { throw new UserError(msg, field); };

async function run(actor: Actor, perm: Permission, fn: (q: Queryable, tenantId: string) => Promise<Result>): Promise<Result> {
  assertCan(actor, perm, { tenantId: actor.tenantId });
  const tenantId = actor.tenantId!;
  try {
    return await withTenant({ tenantId, userId: actor.userId, role: actor.role as "owner" }, (q) => fn(q, tenantId));
  } catch (e) {
    if (e instanceof UserError) return e.field ? { ok: false, error: e.message, field: e.field } : { ok: false, error: e.message };
    if (e instanceof z.ZodError) return { ok: false, error: e.issues[0]?.message ?? "Check the details and try again." };
    if (e instanceof Pay.NotConnected) return { ok: false, error: "Payments aren’t connected yet, so nothing can be charged. Ask Prove and Launch to connect them." };
    if (e instanceof Pay.PaymentsUnavailable) return { ok: false, error: e.message };
    if (e instanceof ReadOnlyAccount) return { ok: false, error: e.message };
    // Lost a race for the same email or username (S-204): a plain answer, not an error screen.
    if (e instanceof AccountExists) return { ok: false, error: e.message };
    throw e;
  }
}

type Log = { action: string; field?: string; before?: string; after?: string; label: string; targetType?: string; targetId?: string; reason?: string };
const log = (q: Queryable, meta: Meta, e: Log) => audit(q, { action: e.action, targetType: e.targetType, targetId: e.targetId, reason: e.reason ?? null,
  ip: meta.ip, userAgent: meta.userAgent, metadata: { field: e.field ?? "—", before: e.before ?? "—", after: e.after ?? "—", label: e.label } });

const Id = z.string().uuid("That person or invite no longer exists.");
const typedName = async (q: Queryable, tenantId: string, typed: string | undefined) => {
  const name = (await Dir.getProfile(q, tenantId))!.name;
  if ((typed ?? "").trim() !== name) refuse(`Type “${name}” exactly to confirm.`);
  return name;
};
async function member(q: Queryable, tenantId: string, id: string) {
  const u = await Dir.getUser(q, Id.parse(id));
  if (!u || u.tenantId !== tenantId) refuse("That person isn’t in your business.");
  return u!;
}

// ---------- Team ----------

/** Sends an email after the change is saved. False when it couldn't go out (logged; the mail module alerts the super admin). */
async function mailed(send: () => Promise<void>): Promise<boolean> {
  try { await send(); return true; }
  catch (e) { console.error(JSON.stringify({ level: "error", msg: "invite email not sent", error: (e as Error).message.slice(0, 200) })); return false; }
}

/**
 * "This email already has an account" tells an owner something about every business on the platform, so it is
 * rationed (S-203, approved 2026-12-16): each such answer is audited, and after `perHour` of them in an hour the owner
 * gets `message` for every new invite or login, taken or not, until the hour has passed. 20 is far above what setting
 * up a real team needs and far below what testing a list of addresses needs.
 */
export const ACCOUNT_CHECKS = {
  perHour: 20,
  message: "You’ve tried a lot of emails that can’t be used in the last hour. Try again in an hour, or ask Prove and Launch for help.",
} as const;

/** The plain answer once the owner is over the hour's ceiling; null while they're under it. Audited either way it ends. */
async function overAccountChecks(q: Queryable, meta: Meta): Promise<Result | null> {
  // One owner's invites and logins run one after another from here to commit, so requests sent all at once can't each
  // count the same rows and pass together (S-207). Other owners aren't held up: the lock is per person.
  await q.query("select pg_advisory_xact_lock(hashtextextended('team.account_check:' || app.current_user_id()::text, 0))");
  if ((await countMine(q, "team.account_check_refused", 60)) < ACCOUNT_CHECKS.perHour) return null;
  // Logged once an hour, not on every request, so a script can't fill the business's audit log with it (S-208).
  if ((await countMine(q, "team.account_check_limited", 60)) === 0) {
    await log(q, meta, { action: "team.account_check_limited", label: "Too many emails that already have an account" });
  }
  return { ok: false, error: ACCOUNT_CHECKS.message };
}

/**
 * Answers "already has an account" (or "username is taken") and audits it. Returned, not thrown, so the audit row
 * commits: that row is what overAccountChecks counts. The address isn't logged: it may be someone at another business.
 */
async function accountRefused(q: Queryable, meta: Meta, field: string, error: string): Promise<Result> {
  await log(q, meta, { action: "team.account_check_refused", label: "Email or username already has an account" });
  return { ok: false, error, field };
}

/** Roles an owner can invite or assign. Owners are made only by ProveAndLaunch. */
export const TEAM_ROLES = ASSIGNABLE_ROLES;
/** A role an owner may give a team member. */
export type TeamRole = (typeof TEAM_ROLES)[number];
const isTeamRole = (r: unknown): r is TeamRole => (TEAM_ROLES as readonly unknown[]).includes(r);

/**
 * Invites someone to the business by email with a role (team.manage). Checks seats and the allowed email domain; the
 * email goes out after commit.
 */
export function inviteMember(actor: Actor, meta: Meta, input: { name: string; email: string; role: TeamRole }) {
  let mailOut: (() => Promise<void>) | null = null;
  return run(actor, "team.manage", async (q, tenantId) => {
    await assertWritable(q, tenantId, "owner");
    const limited = await overAccountChecks(q, meta);
    if (limited) return limited;
    const name = String(input.name ?? "").trim().slice(0, 200);
    const email = String(input.email ?? "").trim().toLowerCase();
    if (!name) refuse("Enter their full name.", "name");
    if (!okEmail(email)) refuse("Enter an email like name@business.com.", "email");
    if (!isTeamRole(input.role)) refuse("Choose a role from the list.", "role");
    const role = input.role;
    const p = (await Dir.getProfile(q, tenantId))!;
    if (p.allowedDomain && email.split("@")[1] !== p.allowedDomain) refuse(`Your settings only allow @${p.allowedDomain} emails. Use one of those, or change it in Settings.`, "email");
    if (await Dir.onTeam(q, tenantId, email)) refuse("This person is already on your team. Use another email.", "email");
    if (await Dir.emailTaken(q, email)) return accountRefused(q, meta, "email", "This email already has a Prove and Launch account. Use another email.");
    const seats = (await Dir.getTenant(q, tenantId))!.seats;
    if ((await Dir.seatsTaken(q, tenantId)) >= seats) refuse(`All ${seats} seats are used. Remove someone or change plan in Billing.`, "email");
    const token = newToken();
    const id = await Dir.createInvitation(q, { tenantId, email, name, role, tokenHash: hashToken(token), invitedBy: actor.userId, days: INVITE_DAYS });
    await log(q, meta, { action: "team.invited", targetType: "invitation", targetId: id, field: "Role", after: roleLabel(role), label: `Invited ${name}` });
    await publish(q, { type: "user.invited", tenantId, payload: { email, role } });
    const inviter = (await Dir.userNames(q, [actor.userId])).get(actor.userId) ?? "Your manager";
    mailOut = () => mailInvitation({ to: email, business: p.name, inviter, token });
    return ok(`Invite sent to ${email}`, { id });
  }).then(async (r) => {
    if (!r.ok || !mailOut) return r;
    // The invite is saved either way; if the email couldn't go out, say so plainly (the super admin is alerted by the mail module).
    if (!(await mailed(mailOut))) return ok(`Invite saved, but the email couldn’t be sent just now. Use “Resend invite” in a few minutes.`, r.data);
    return r;
  });
}

/**
 * Creates a login straight away, without an email: a username or email, and a temporary password the owner types or we
 * generate (shown once, never stored or logged in clear). The person must choose their own password at first sign-in.
 */
export async function createMemberLogin(actor: Actor, meta: Meta, input: { name: string; login: string; role: TeamRole; password?: string }): Promise<Result> {
  assertCan(actor, "team.manage", { tenantId: actor.tenantId });
  const name = String(input?.name ?? "").trim().slice(0, 200);
  const login = Logins.parseLogin(input?.login);
  if (!name) return { ok: false, error: "Enter their full name.", field: "name" };
  if (!login) return { ok: false, error: "Enter a work email, or a username of 3 to 40 letters, numbers, dots or dashes.", field: "login" };
  if (!isTeamRole(input.role)) return { ok: false, error: "Choose a role from the list.", field: "role" };
  const role = input.role;
  const pw = await Logins.prepareTempPassword(input.password);
  if (!pw.ok) return { ok: false, error: pw.error, field: "password" };
  return run(actor, "team.manage", async (q, tenantId) => {
    await assertWritable(q, tenantId, "owner");
    const limited = await overAccountChecks(q, meta);
    if (limited) return limited;
    const p = (await Dir.getProfile(q, tenantId))!;
    if (login.kind === "email" && p.allowedDomain && login.value.split("@")[1] !== p.allowedDomain) refuse(`Your settings only allow @${p.allowedDomain} emails. Use one of those, a username, or change it in Settings.`, "login");
    if (await Logins.loginInUse(q, login)) return accountRefused(q, meta, "login", login.kind === "email" ? "This email already has a Prove and Launch account. Use another email." : "That username is taken. Try another, like adding a number.");
    // A waiting invite for the same email is replaced by this login (and stops holding a seat).
    if (login.kind === "email") await Logins.closeInvitations(q, tenantId, login.value);
    const seats = (await Dir.getTenant(q, tenantId))!.seats;
    if ((await Dir.seatsTaken(q, tenantId)) >= seats) refuse(`All ${seats} seats are used. Remove someone or change plan in Billing.`, "login");
    const id = await Logins.insertLogin(q, { tenantId, role, name, login, hash: pw.hash });
    await log(q, meta, { action: "team.login_created", targetType: "user", targetId: id, field: "Role", after: roleLabel(role),
      label: `Login created for ${name} (${login.kind}, temporary password${pw.generated ? " generated" : " set by owner"})` });
    await publish(q, { type: "user.joined", tenantId, payload: { userId: id, role } });
    return ok(`Login created for ${name}. They choose their own password when they first sign in.`,
      { id, login: login.value, ...(pw.generated ? { password: pw.password } : {}) });
  });
}

/** Sends an open invitation again with a fresh link and expiry (team.manage). */
export function resendInvite(actor: Actor, meta: Meta, input: { id: string }) {
  let mailOut: (() => Promise<void>) | null = null;
  return run(actor, "team.manage", async (q, tenantId) => {
    await assertWritable(q, tenantId, "owner");
    const inv = await Dir.getInvitation(q, Id.parse(input.id));
    if (!inv || inv.tenantId !== tenantId) refuse("That invite no longer exists.");
    const token = newToken();
    await Dir.refreshInvitation(q, inv!.id, hashToken(token), INVITE_DAYS);
    await log(q, meta, { action: "team.invite_resent", targetType: "invitation", targetId: inv!.id, label: `Invite sent again to ${inv!.name}` });
    const p = (await Dir.getProfile(q, tenantId))!;
    const inviter = (await Dir.userNames(q, [actor.userId])).get(actor.userId) ?? "Your manager";
    mailOut = () => mailInvitation({ to: inv!.email, business: p.name, inviter, token });
    return ok(`Invite sent again to ${inv!.email}`);
  }).then(async (r) => {
    if (!r.ok || !mailOut) return r;
    if (!(await mailed(mailOut))) return { ok: false, error: "The email couldn’t be sent just now. Try again in a few minutes." } as Result;
    return r;
  });
}

/** Withdraws an open invitation (team.manage). */
export function withdrawInvite(actor: Actor, meta: Meta, input: { id: string }) {
  return run(actor, "team.manage", async (q, tenantId) => {
    const inv = await Dir.getInvitation(q, Id.parse(input.id));
    if (!inv || inv.tenantId !== tenantId) refuse("That invite no longer exists.");
    await Dir.setInvitationRevoked(q, inv!.id, true);
    await log(q, meta, { action: "team.invite_withdrawn", targetType: "invitation", targetId: inv!.id, field: "Status", before: "Invited", after: "Withdrawn", label: `Invite withdrawn for ${inv!.name}` });
    await publish(q, { type: "user.invite_withdrawn", tenantId, payload: { email: inv!.email } });
    return ok("Invite withdrawn", { id: inv!.id, name: inv!.name });
  });
}

/** Removes a person (or withdraws a waiting invite). Their work stays; their accounts move to `moveTo`. */
export function removeMember(actor: Actor, meta: Meta, input: { id: string; moveTo?: string | null }) {
  return run(actor, "team.manage", async (q, tenantId) => {
    const id = Id.parse(input.id);
    const inv = await Dir.getInvitation(q, id);
    if (inv && inv.tenantId === tenantId) {
      await Dir.setInvitationRevoked(q, id, true);
      await log(q, meta, { action: "team.invite_withdrawn", targetType: "invitation", targetId: id, field: "Status", before: "Invited", after: "Withdrawn", label: `Invite withdrawn for ${inv.name}` });
      await publish(q, { type: "user.invite_withdrawn", tenantId, payload: { email: inv.email } });
      return ok(`${inv.name} removed`, { id, kind: "invite" });
    }
    if (id === actor.userId) refuse("You can’t remove yourself. Only Prove and Launch can change who the owner is.");
    const u = await member(q, tenantId, id);
    if (u.role === "owner") refuse("Only Prove and Launch can remove an owner.");
    if (u.status === "disabled") refuse(`${u.name} was already removed.`);
    let to: string | null = null;
    if (input.moveTo) {
      const t = await member(q, tenantId, input.moveTo);
      if (t.id === u.id || t.status !== "active") refuse("Choose someone active to take their accounts.");
      if (!sells(t)) refuse("Choose someone who sells to take their accounts.");
      to = t.id;
    }
    await Dir.setUserStatus(q, u.id, "disabled");
    await revokeAllSessions(u.id, q);
    const toName = to ? (await Dir.userNames(q, [to])).get(to) : null;
    await log(q, meta, { action: "team.removed", targetType: "user", targetId: u.id, field: "Status", before: "Active", after: "Removed",
      label: `${u.name} removed${toName ? ` · accounts moved to ${toName}` : ""}` });
    // Their open leads move to the chosen person, or to the owner, so no customer is left without a salesperson.
    await reassignOpenLeads(q, tenantId, u.id, to ?? actor.userId);
    await publish(q, { type: "user.removed", tenantId, payload: { userId: u.id, accountsTo: to } });
    return ok(`${u.name} removed`, { id: u.id, kind: "user" });
  });
}

/**
 * The owner makes someone a marketing lead, marketing member or salesperson (several leads are fine). Nobody changes
 * their own role and only ProveAndLaunch makes owners (canAssignRole, and the database refuses it too).
 */
export function changeRole(actor: Actor, meta: Meta, input: { id: string; role: TeamRole }) {
  return run(actor, "team.manage", async (q, tenantId) => {
    if (!isTeamRole(input.role)) refuse("Choose a role from the list.", "role");
    const u = await member(q, tenantId, input.id);
    const check = canAssignRole(actor, { userId: u.id, tenantId: u.tenantId, currentRole: u.role as Actor["role"] }, input.role, (await Dir.listOwners(q, tenantId)).length);
    if (!check.ok) refuse(check.reason);
    if (u.status !== "active") refuse(`${u.name} isn’t active. Restore them first.`);
    if (u.role === input.role) return ok(`${u.name} is already ${roleLabel(input.role)}`);
    // Someone leaving sales hands their open leads to the owner, so no customer is left without a salesperson.
    const moved = sells(u) ? await reassignOpenLeads(q, tenantId, u.id, actor.userId) : 0;
    // A new role offers different services, so services, parts and extra jobs chosen beside the old one start over rather
    // than leaving them with nothing (the owner can choose again on the same page). The database clears them with the role
    // (identity.reset_switches_on_role, migration 0125); each is recorded here, because clearing one can open something.
    await Dir.setRole(q, u.id, input.role);
    const hadLimit = !!u.services, wasOff = tidyPartsOff(u.partsOff), hadJobs = u.jobs.length > 1;
    await log(q, meta, { action: "team.role_changed", targetType: "user", targetId: u.id, field: "Role", before: roleLabel(u.role), after: roleLabel(input.role),
      label: `${u.name} is now ${roleLabel(input.role)}${moved ? ` · ${moved} open lead${moved === 1 ? "" : "s"} moved to you` : ""}${hadLimit ? " · services reset to everything their role allows" : ""}` });
    if (hadJobs) {
      await log(q, meta, { action: "team.jobs_changed", targetType: "user", targetId: u.id, field: "Works as", before: u.jobs.map(roleLabel).join(" + "), after: roleLabel(input.role),
        label: `${u.name} now works as ${roleLabel(input.role)} only` });
      await publish(q, { type: "user.jobs_changed", tenantId, payload: { userId: u.id, roles: [input.role] } });
    }
    if (wasOff.length) {
      await log(q, meta, { action: "team.parts_changed", targetType: "user", targetId: u.id, field: "What they see", before: partList(wasOff), after: partList([]),
        label: `${u.name} sees every part of their services again` });
      await publish(q, { type: "user.parts_changed", tenantId, payload: { userId: u.id, off: [] } });
    }
    await publish(q, { type: "user.role_changed", tenantId, payload: { userId: u.id, from: u.role, to: input.role } });
    if (hadLimit) await publish(q, { type: "user.services_changed", tenantId, payload: { userId: u.id, services: null } });
    return ok(`${u.name} is now ${roleLabel(input.role)}`, { id: u.id, from: u.role });
  });
}

const ServicesInput = z.object({
  id: z.string(),
  services: z.array(z.enum(SERVICES, { message: "Choose services from the list." })).max(SERVICES.length),
  /** Manager or head instead of the ordinary role, in departments their main role isn't in (platform/identity/jobs.ts). */
  levels: z.array(z.enum(ASSIGNABLE_ROLES, { message: "Choose a level from the list." })).max(3).optional(),
  /** Parts switched off inside those services. Left out: no change to them. */
  partsOff: PartList.optional(),
});

/**
 * The owner chooses what someone does (Team → person → What they can use). Switching on a service their main role
 * doesn't include gives them that department's job as well; switching it off takes the job away. Nobody chooses their own, owners
 * always have everything, and the database refuses both too (migration 0090).
 *
 * `services` lists what is switched on, out of what the business has and their jobs can use. When every one of those is
 * on, the person is stored as "no limit", so a product the business adds later reaches them without another visit here.
 */
export function setServices(actor: Actor, meta: Meta, input: z.input<typeof ServicesInput>) {
  return run(actor, "team.manage", async (q, tenantId) => {
    const p = ServicesInput.parse(input);
    const u = await member(q, tenantId, p.id);
    if (u.id === actor.userId) refuse("Nobody chooses their own services.");
    if (u.role === "owner") refuse("Owners always have every service your business has.");
    if (u.status !== "active") refuse(`${u.name} isn’t active. Restore them first.`);
    const products = (await Dir.getTenant(q, tenantId))!.products;
    // Switching on a service their main role lacks gives them that department's job too (owner, 22 Dec 2026). Agents
    // stay with owners, whatever is sent.
    const main = u.role as Actor["role"];
    const wanted = p.services.filter((s) => s !== "agents" && products[SERVICE_INFO[s].product]);
    const hadLevels = u.jobs.slice(1) as AssignableRole[];
    // A department whose product is off isn't on the owner's screen, so its job is kept as it was, not dropped unseen.
    const unseen = hadLevels.filter((r) => !products[SERVICE_INFO[departmentFor(r)!].product]);
    const also = [...alsoRolesFor(main, wanted, p.levels ?? hadLevels, products), ...unseen];
    const jobs = [main, ...also];
    const jobsChanged = [...also].sort().join() !== [...hadLevels].sort().join();
    const jobNames = (x: readonly string[]) => x.map(roleLabel).join(" + ");
    const offered = servicesForJobs(jobs, products);
    const chosen = SERVICES.filter((s) => p.services.includes(s) && offered.includes(s));
    const keptServices = unseen.flatMap((r) => SERVICES.filter((s) => (s === departmentFor(r) || (s === "voice" && departmentFor(r) === "sales")) && (!u.services || u.services.includes(s))));
    const next: Service[] | null = offered.every((s) => chosen.includes(s)) ? null : SERVICES.filter((s) => chosen.includes(s) || keptServices.includes(s));
    // No limit reads as "Everything" (their jobs allow). What they had is read against the jobs they had.
    const before = servicesForJobs(u.jobs, products);
    const label = (x: readonly Service[] | null, of = offered) => (x ? serviceList(x.filter((s) => of.includes(s))) : "Everything");
    const was = label(u.services, before);
    // Single parts inside the services (migration 0125): only ones this person could otherwise use, and none of what
    // someone above the owner already switched off.
    const wasOff = tidyPartsOff(u.partsOff);
    const nextOff = p.partsOff ? keepHiddenOff(wasOff, partsForRole(jobs, products, actor.partsOff), p.partsOff) : wasOff;
    const partsChanged = nextOff.join() !== wasOff.join();
    if (jobsChanged) {
      // Someone who stops selling hands their open leads to the owner, as when their role changes.
      const moved = sells(u) && !sells({ role: main, jobs }) ? await reassignOpenLeads(q, tenantId, u.id, actor.userId) : 0;
      await Dir.setAlsoRoles(q, u.id, also);
      await log(q, meta, { action: "team.jobs_changed", targetType: "user", targetId: u.id, field: "Works as", before: jobNames(u.jobs), after: jobNames(jobs),
        label: `${u.name} now works as ${jobNames(jobs)}${moved ? ` · ${moved} open lead${moved === 1 ? "" : "s"} moved to you` : ""}` });
      await publish(q, { type: "user.jobs_changed", tenantId, payload: { userId: u.id, roles: jobs } });
    }
    if (was === label(next) && !partsChanged && !jobsChanged) return ok(`No change for ${u.name}`);
    if (partsChanged) {
      await Dir.setPersonParts(q, u.id, nextOff);
      await log(q, meta, { action: "team.parts_changed", targetType: "user", targetId: u.id, field: "What they see", before: partList(wasOff), after: partList(nextOff),
        label: nextOff.length ? `${u.name} doesn’t see ${partList(nextOff)}` : `${u.name} sees every part of their services` });
      await publish(q, { type: "user.parts_changed", tenantId, payload: { userId: u.id, off: nextOff } });
    }
    // Stored even when the words are the same: "no limit" and a full list differ once the business adds a product.
    await Dir.setServices(q, u.id, next);
    if (was === label(next)) return ok(`Saved for ${u.name}. They see the change on their next page.`, { id: u.id, services: next });
    await log(q, meta, { action: "team.services_changed", targetType: "user", targetId: u.id, field: "Services", before: was, after: label(next),
      label: `${u.name} can use ${label(next) === "None" ? "nothing yet" : label(next).toLowerCase()}` });
    await publish(q, { type: "user.services_changed", tenantId, payload: { userId: u.id, services: next } });
    return ok(`Services saved for ${u.name}. They see the change on their next page.`, { id: u.id, services: next });
  });
}

/** Gives a removed member their access back, if a seat is free (team.manage). */
export function restoreMember(actor: Actor, meta: Meta, input: { id: string }) {
  return run(actor, "team.manage", async (q, tenantId) => {
    await assertWritable(q, tenantId, "owner");
    const id = Id.parse(input.id);
    const inv = await Dir.getInvitation(q, id);
    if (inv && inv.tenantId === tenantId) {
      await Dir.setInvitationRevoked(q, id, false);
      await log(q, meta, { action: "team.invite_restored", targetType: "invitation", targetId: id, label: `Invite restored for ${inv.name}` });
      return ok(`${inv.name} restored`);
    }
    const u = await member(q, tenantId, id);
    if (u.status !== "disabled") return ok(`${u.name} restored`);
    const seats = (await Dir.getTenant(q, tenantId))!.seats;
    if ((await Dir.seatsTaken(q, tenantId)) >= seats) refuse(`All ${seats} seats are used. Remove someone or change plan in Billing.`);
    await Dir.setUserStatus(q, u.id, "active");
    await log(q, meta, { action: "team.restored", targetType: "user", targetId: u.id, field: "Status", before: "Removed", after: "Active", label: `${u.name} restored` });
    await publish(q, { type: "user.restored", tenantId, payload: { userId: u.id } });
    return ok(`${u.name} restored`);
  });
}

/**
 * Signs someone out everywhere. A person with an email gets a reset link; a username-only person (no email to send to)
 * gets a new temporary password, shown to the owner once, which they must replace at their next sign-in.
 */
export function resetAccess(actor: Actor, meta: Meta, input: { id: string }) {
  let email: string | null = null;
  return Logins.prepareTempPassword(undefined).then((pw) => run(actor, "team.manage", async (q, tenantId) => {
    const u = await member(q, tenantId, input.id);
    if (u.id === actor.userId) refuse("To change your own password, sign out and choose Reset my password.");
    if (u.status !== "active") refuse(`${u.name} can’t sign in right now, so there’s nothing to reset.`);
    const addr = await Dir.userEmail(q, u.id);
    // A co-owner without an email would get a temporary password the other owner could read (security review L4).
    // Owners are assigned by ProveAndLaunch, so their access is reset by ProveAndLaunch too.
    if (u.role === "owner" && Logins.hasNoEmail(addr)) refuse(`${u.name} signs in with a username, so Prove and Launch support resets their access. Contact support from Settings.`);
    await revokeAllSessions(u.id, q);
    const temp = Logins.hasNoEmail(addr) && pw.ok;
    if (temp) await Logins.setTempPassword(q, u.id, pw.hash);
    else email = addr;
    await log(q, meta, { action: "team.access_reset", targetType: "user", targetId: u.id, label: `Access reset for ${u.name}${temp ? " · new temporary password" : ""}` });
    await publish(q, { type: "user.access_reset", tenantId, payload: { userId: u.id } });
    return temp && pw.ok
      ? ok(`Access reset for ${u.name}. Give them the new temporary password.`, { id: u.id, password: pw.password })
      : ok("Access reset · new link sent");
  })).then(async (r) => { if (r.ok && email) await requestPasswordReset(email, "access_reset"); return r; });
}

// ---------- Settings ----------

/** Business settings an owner can change from the settings screen. */
export type SettingsPatch = Partial<{ name: string; website: string; industry: string; logo: string; accent: string; allowedDomain: string; signOutAfter: string; keepRecordings: string }>;
const LABEL: Record<keyof SettingsPatch, string> = { name: "Name", website: "Website", industry: "Industry", logo: "Logo", accent: "Colour",
  signOutAfter: "Sign-out time", keepRecordings: "Recordings", allowedDomain: "Email domain" };

/** Saves the changed business settings and audits each field's before and after (business.settings). */
export function saveSettings(actor: Actor, meta: Meta, patch: SettingsPatch) {
  return run(actor, "business.settings", async (q, tenantId) => {
    await assertWritable(q, tenantId, "owner");
    const keys = (Object.keys(LABEL) as (keyof SettingsPatch)[]).filter((k) => patch[k] !== undefined);
    if (!keys.length) refuse("Nothing changed.");
    const v = Object.fromEntries(keys.map((k) => [k, String(patch[k]).trim()])) as SettingsPatch;
    if (v.name !== undefined) {
      if (!v.name) refuse("Enter your business name.", "name");
      if (v.name.length > 200) refuse("Use 200 characters or fewer.", "name");
      if (await Dir.nameTakenByOther(q, tenantId, v.name)) refuse("A business with this name already uses Prove and Launch. Add your city or trading name.", "name");
    }
    if (v.website && !/^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(v.website)) refuse("Enter a web address like https://business.com.", "website");
    if (v.industry !== undefined && !(INDUSTRIES as readonly string[]).includes(v.industry)) refuse("Choose an industry. Pick Other if none fits.", "industry");
    if (v.logo !== undefined && v.logo.length > 14) refuse("Use 14 characters or fewer.", "logo");
    if (v.accent !== undefined && !/^#[0-9a-f]{6}$/i.test(v.accent)) refuse("Choose a colour.", "accent");
    if (v.allowedDomain !== undefined) {
      v.allowedDomain = v.allowedDomain.toLowerCase();
      if (v.allowedDomain && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(v.allowedDomain)) refuse("Enter just the domain, like business.com.", "allowedDomain");
    }
    if (v.signOutAfter !== undefined && !(v.signOutAfter in SIGN_OUT_AFTER)) refuse("Choose 1 hour or 8 hours.", "signOutAfter");
    if (v.keepRecordings !== undefined && !(KEEP_RECORDINGS as readonly string[]).includes(v.keepRecordings)) refuse("Choose how long to keep recordings.", "keepRecordings");

    await Dir.updateProfile(q, tenantId, {
      name: v.name, website: v.website === undefined ? undefined : v.website || null, industry: v.industry,
      allowedDomain: v.allowedDomain === undefined ? undefined : v.allowedDomain || null,
      sessionHours: v.signOutAfter === undefined ? undefined : SIGN_OUT_AFTER[v.signOutAfter as keyof typeof SIGN_OUT_AFTER],
    });
    if (v.logo !== undefined || v.accent !== undefined || v.keepRecordings !== undefined) {
      const b = await getBranding(q, tenantId);
      await saveBranding(q, tenantId, { logoText: v.logo ?? b.logoText, accent: (v.accent ?? b.accent).toUpperCase(), keepRecordings: v.keepRecordings ?? b.keepRecordings });
    }
    const fields = keys.map((k) => LABEL[k]).join(", ");
    await log(q, meta, { action: "settings.changed", targetType: "business", targetId: tenantId, field: fields, label: "Settings changed" });
    await publish(q, { type: "settings.changed", tenantId, payload: { fields: keys } });
    if (v.name) await publish(q, { type: "business.updated", tenantId, payload: { businessId: tenantId, fields: ["name"] } });
    return ok("Settings saved");
  });
}

/** Turns two-step sign-in on or off for everyone in the business (business.settings). */
export function setRequireMfa(actor: Actor, meta: Meta, input: { on: boolean; typed?: string }) {
  return run(actor, "business.settings", async (q, tenantId) => {
    const on = z.boolean().parse(input.on);
    if (!on) await typedName(q, tenantId, input.typed);
    await Dir.updateProfile(q, tenantId, { requireMfa: on });
    await log(q, meta, { action: "settings.mfa_changed", targetType: "business", targetId: tenantId, field: "Two-step sign-in",
      before: on ? "Optional" : "Required", after: on ? "Required" : "Optional", label: `Two-step sign-in ${on ? "required" : "made optional"}` });
    return ok(on ? "Two-step sign-in is required" : "Two-step sign-in is optional now");
  });
}

const csvCell = (x: unknown) => { let s = String(x ?? ""); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return `"${s.replace(/"/g, '""')}"`; };

/**
 * "Export everything": one file of accounts, contacts and deals, one of calls and notes. The rows come from the sales
 * module's own export. Owner-only, needs the business name typed, and audited, because it hands out customer details.
 */
export function exportData(actor: Actor, meta: Meta, input: { typed: string }) {
  return run(actor, "business.settings", async (q, tenantId) => {
    await typedName(q, tenantId, input.typed);
    const book = await exportBook(q, tenantId);
    const csv = (head: string[], rows: unknown[][]) => [head, ...rows].map((r) => r.map(csvCell).join(",")).join("\n");
    const files = [
      { filename: "business-data.csv", csv: csv(["Account", "Contact", "Email", "Phone", "Deal", "Stage", "Value", "Do not contact"], book.contacts.map((c) => [c.account, c.contact, c.email, c.phone, c.deal, c.stage, c.value, c.doNotContact])) },
      { filename: "business-activity.csv", csv: csv(["When (UTC)", "Contact", "Account", "What", "Call result", "Outcome", "Notes", "By"],
        book.activity.map((a) => [a.at.toISOString().replace("T", " ").slice(0, 19), a.contact, a.account, a.what, a.callResult, a.outcome, a.notes, a.by])) },
    ];
    await log(q, meta, { action: "business.data_exported", targetType: "business", targetId: tenantId, field: "Rows", after: String(book.contacts.length + book.activity.length),
      label: "Data exported · accounts, contacts, deals, calls" });
    return ok("Export started", { files });
  });
}

const ActivityExport = z.object({ who: z.string().uuid().nullable().optional(), days: z.union([z.literal(1), z.literal(7), z.literal(30), z.literal(90)]).nullable().optional() });

/**
 * Downloads the Activity list as CSV, for everyone or one person, for the owner's own reports (asked for 2026-12-20).
 * Owner-only (business.settings, like the page), at most 5,000 rows, and audited, since it hands the team's work out of
 * the app. Cells are CSV-escaped and formula-safe (csvCell).
 */
export function exportActivity(actor: Actor, meta: Meta, input: z.input<typeof ActivityExport>) {
  return run(actor, "business.settings", async (q, tenantId) => {
    const p = ActivityExport.parse(input);
    const who = p.who ? await member(q, tenantId, p.who) : null;
    const rows = await activity(q, tenantId, { who: who?.id ?? null, days: p.days ?? null, limit: 5000 });
    const csv = [["When (UTC)", "Who", "What", "Detail"], ...rows.map((r) => [new Date(r.at).toISOString().replace("T", " ").slice(0, 19), r.who, r.action, r.detail])]
      .map((r) => r.map(csvCell).join(",")).join("\n");
    const scope = `${who ? who.name : "Everyone"}${p.days ? ` · last ${p.days} day${p.days === 1 ? "" : "s"}` : " · all time"}`;
    await log(q, meta, { action: "activity.exported", targetType: who ? "user" : "business", targetId: who?.id ?? tenantId, field: "Rows", after: String(rows.length),
      label: `Activity downloaded · ${scope}` });
    return ok(`Downloaded ${rows.length} entr${rows.length === 1 ? "y" : "ies"}`, { csv, filename: `activity-${who ? who.name.toLowerCase().replace(/[^a-z0-9]+/g, "-") : "everyone"}.csv` });
  });
}

/** Asks the platform to close the business; the owner must type its name (business.settings). */
export function requestClosing(actor: Actor, meta: Meta, input: { typed: string }) {
  return run(actor, "business.settings", async (q, tenantId) => {
    const name = await typedName(q, tenantId, input.typed);
    const p = (await Dir.getProfile(q, tenantId))!;
    if (p.closingRequestedAt) refuse("You’ve already asked to close this business. Prove and Launch will confirm by email.");
    await Dir.updateProfile(q, tenantId, { closingRequestedAt: new Date() });
    await log(q, meta, { action: "business.closing_requested", targetType: "business", targetId: tenantId, label: `Closing requested for ${name}` });
    await publish(q, { type: "business.closing_requested", tenantId, payload: { businessId: tenantId } });
    return ok("Request sent. Prove and Launch will confirm by email.");
  });
}

// ---------- Billing ----------

/** Moves the business to another published plan (billing.manage). */
export function changePlan(actor: Actor, meta: Meta, input: { planKey: string }) {
  return run(actor, "billing.manage", async (q, tenantId) => {
    const pb = await priceBook(q);
    const t = (await Dir.getTenant(q, tenantId))!;
    const next = pb.plans.find((p) => p.key === input.planKey) ?? refuse("That plan isn’t available.");
    const cur = pb.plans.find((p) => p.key === t.planKey);
    if (next.key === t.planKey) refuse("Choose a different plan first");
    const used = await Dir.seatsTaken(q, tenantId);
    if (used > next.seats) refuse(`Remove people first: ${used} seats used, ${next.name} has ${next.seats}`);
    await Dir.updateTenant(q, tenantId, { planKey: next.key, planId: next.id, seats: next.seats });
    await Billing.updateAccount(q, tenantId, { planChosenAt: new Date() });
    await log(q, meta, { action: "plan.changed", targetType: "business", targetId: tenantId, field: "Plan", before: cur?.name ?? "—", after: next.name,
      label: `Plan changed · ${cur?.name ?? "—"} → ${next.name}` });
    await publish(q, { type: "plan.changed", tenantId, payload: { businessId: tenantId, fromPlanId: cur?.id ?? null, toPlanId: next.id } });
    // Starts with the next invoice; with no card yet, the subscription begins when one is added.
    // A Stripe outage doesn't undo the change: the subscription catches up on the next scheduled run.
    if (Pay.stripeConnected() && !(await Pay.syncSubscriptionOrLater(q, tenantId)))
      return ok(`You’re on ${next.name} now. Your next invoice will update in a few minutes.`, { from: cur?.key ?? null });
    return ok(`You’re on ${next.name} now`, { from: cur?.key ?? null });
  });
}

/**
 * Opens a Stripe Checkout session to add a card or buy credits (billing.manage). Refused when Stripe isn't connected.
 */
export function startCheckout(actor: Actor, meta: Meta, input: { kind: "card" } | { kind: "credits"; credits: number }) {
  return run(actor, "billing.manage", async (q, tenantId) => {
    if (!Pay.stripeConnected()) throw new Pay.NotConnected();
    const p = (await Dir.getProfile(q, tenantId))!;
    const who = { business: p.name, email: (await Dir.userEmail(q, actor.userId)) ?? "" };
    if (input.kind === "card") return ok("Opening the secure payment page", { url: await Pay.startCardCheckout(q, tenantId, actor.userId, who) });
    const credits = Number(input.credits);
    if (!(CREDIT_PACKS as readonly number[]).includes(credits)) refuse("Choose one of the packs.");
    const cents = Math.round(credits * (await priceBook(q)).unit * 100);
    await log(q, meta, { action: "credits.checkout_started", targetType: "business", targetId: tenantId, field: "Credits", after: num(credits), label: `Started buying ${num(credits)} credits` });
    return ok("Opening the secure payment page", { url: await Pay.startCreditCheckout(q, tenantId, actor.userId, who, credits, cents) });
  });
}

/** Stripe's customer portal: card, invoices and billing details. Works while the account is read-only, so an owner can always pay. */
export function openPortal(actor: Actor, meta: Meta) {
  return run(actor, "billing.manage", async (q, tenantId) => {
    if (!Pay.stripeConnected()) throw new Pay.NotConnected();
    const p = (await Dir.getProfile(q, tenantId))!;
    const url = await Pay.startPortal(q, tenantId, { business: p.name, email: (await Dir.userEmail(q, actor.userId)) ?? "" });
    await log(q, meta, { action: "billing.portal_opened", targetType: "business", targetId: tenantId, label: "Opened the billing portal" });
    return ok("Opening your billing portal", { url });
  });
}

/** The return page from Stripe. Stripe's own record decides; the webhook may have done this already. */
export function confirmCheckout(actor: Actor, meta: Meta, input: { sessionId: string }) {
  return run(actor, "billing.manage", async (q, tenantId) => {
    const id = z.string().regex(/^cs_[A-Za-z0-9_]{8,200}$/, "We couldn’t find that payment. Nothing was charged.").parse(input.sessionId);
    const local = await Billing.getCheckout(q, id);
    if (!local || local.tenant_id !== tenantId) refuse("We couldn’t find that payment. Nothing was charged.");
    const r = await Pay.fulfillCheckout(q, tenantId, id);
    if (!r) refuse(local!.kind === "credits" ? "The payment hasn’t gone through yet. Nothing was charged." : "The card wasn’t saved. Try again.");
    void meta;
    return r!.kind === "credits" ? ok(`${num(r!.credits)} credits added`) : ok("Card updated");
  });
}

// ---------- The branded app (white-label) ----------

const Colour = z.string().regex(/^#[0-9a-f]{6}$/i, "Choose a colour.").transform((c) => c.toUpperCase());
const Look = z.object({
  appName: z.string().max(200).transform((x) => x.trim()),
  brandColour: Colour, accentColour: Colour,
});

/**
 * Saves the branded app's name and colours (business.settings). An empty name turns branding off and the platform's own
 * look comes back. Text colours are chosen for contrast automatically, so any colour keeps the app readable.
 */
export function saveAppLook(actor: Actor, meta: Meta, input: { appName: string; brandColour: string; accentColour: string }) {
  return run(actor, "business.settings", async (q, tenantId) => {
    await assertWritable(q, tenantId, "owner");
    const v = Look.parse(input);
    if (v.appName.length > WL.MAX_APP_NAME) refuse(`Use ${WL.MAX_APP_NAME} characters or fewer.`, "appName");
    if (/[\u0000-\u001f\u007f<>]/.test(v.appName)) refuse("Use letters, numbers and simple punctuation.", "appName");
    const before = await WL.getAppBrand(q, tenantId);
    await WL.saveLook(q, tenantId, { appName: v.appName || null, brandColour: v.brandColour, accentColour: v.accentColour }, actor.userId);
    await log(q, meta, { action: "branding.look_changed", field: "App name, colours",
      before: `${before.appName ?? "—"} · ${before.brandColour} · ${before.accentColour}`, after: `${v.appName || "—"} · ${v.brandColour} · ${v.accentColour}`,
      label: v.appName ? `Branded app saved as ${v.appName}` : "Branded app turned off" });
    await publish(q, { type: "settings.changed", tenantId, payload: { fields: ["branding"] } });
    return ok(v.appName ? "Branded app saved" : "Branding off. Your app uses the standard look.");
  });
}

/**
 * Uploads the branded app's logo: PNG, JPEG or WebP, 100 KB at most, checked from the file's own bytes (the name and the
 * browser's type are ignored). SVG is refused because it can carry script.
 */
export function uploadAppLogo(actor: Actor, meta: Meta, file: { bytes: Uint8Array; size: number }) {
  return run(actor, "business.settings", async (q, tenantId) => {
    await assertWritable(q, tenantId, "owner");
    if (!file.size) refuse("Choose an image file.", "appLogo");
    if (file.size > WL.MAX_LOGO_BYTES) refuse("Use an image of 100 KB or less.", "appLogo");
    const mime = WL.sniffImage(file.bytes) ?? refuse("Use a PNG, JPEG or WebP image.", "appLogo");
    await WL.saveLogo(q, tenantId, { mime, bytes: Buffer.from(file.bytes) }, actor.userId);
    await log(q, meta, { action: "branding.logo_changed", field: "Logo", after: `${mime.replace("image/", "").toUpperCase()}, ${Math.ceil(file.size / 1024)} KB`, label: "Logo uploaded" });
    return ok("Logo saved");
  });
}

/** Removes the branded app's logo (the app name shows instead). */
export function removeAppLogo(actor: Actor, meta: Meta) {
  return run(actor, "business.settings", async (q, tenantId) => {
    await assertWritable(q, tenantId, "owner");
    await WL.saveLogo(q, tenantId, null, actor.userId);
    await log(q, meta, { action: "branding.logo_changed", field: "Logo", before: "Logo", after: "—", label: "Logo removed" });
    return ok("Logo removed");
  });
}

// ---------- Asking for another product ----------

/**
 * Asks the platform to switch on another product (Billing). Only the platform switches products on; the request waits in
 * the console. One request per product at a time; a product already on can't be asked for.
 */
/**
 * The owner sets or removes the business's monthly AI cap (owner's choice 2026-12-14: the owner sets it, no cap by
 * default). Owner only (billing.manage, checked on the server), audited with the old and new value.
 */
export function setAiMonthlyCap(actor: Actor, meta: Meta, input: { cap: number | null }) {
  return run(actor, "billing.manage", async (q, tenantId) => {
    const cap = AiCapInput.parse(input?.cap ?? null);
    const before = await AiCap.saveAiCap(q, tenantId, cap);
    const show = (v: number | null) => (v === null ? "No limit" : `${v} credits a month`);
    await log(q, meta, { action: "billing.ai_cap_set", field: "Monthly AI limit", before: show(before), after: show(cap),
      label: cap === null ? "Removed the monthly AI limit" : `Set the monthly AI limit to ${cap} credits`, targetType: "tenant", targetId: tenantId });
    return ok(cap === null ? "Limit removed. AI drafts and call summaries aren’t capped." : `Saved. AI drafts and call summaries stop for the month at ${cap.toLocaleString("en-US")} credits.`);
  });
}
const AiCapInput = z.union([z.null(), z.number({ message: "Enter a whole number of credits." })
  .int("Enter a whole number of credits.").min(1, "Enter at least 1 credit, or remove the limit.").max(AiCap.AI_CAP_MAX, "Enter 10,000,000 credits or fewer, or remove the limit.")]);

/**
 * The owner asks the platform to switch on a product (Prove, Launch, Run or SMS). Only the platform switches
 * products on; audited.
 */
export function requestProduct(actor: Actor, meta: Meta, input: { product: Product }) {
  return run(actor, "billing.manage", async (q, tenantId) => {
    const product = z.enum(PRODUCTS, { message: "Choose Prove, Launch, Run or SMS." }).parse(input?.product);
    const name = PRODUCT_INFO[product].name;
    const current = (await Dir.getTenant(q, tenantId))?.products;
    if (actor.products?.[product] || current?.[product]) refuse(`${name} is already part of your plan.`);
    // SMS is texting inside Launch or Run (decided 2026-12-08), so it can only be added to one of them.
    if (product === "sms" && current && !smsHome(current)) refuse("SMS texts from Launch or Run. Ask for one of those first.");
    const id = await Dir.createProductRequest(q, tenantId, product, actor.userId);
    if (!id) return ok(`You’ve already asked for ${name}. We’ll let you know.`);
    await log(q, meta, { action: "product.requested", field: name, before: "Off", after: "Requested", label: `Asked for ${name}`, targetType: "product_request", targetId: id });
    await publish(q, { type: "product.requested", tenantId, payload: { requestId: id, product } });
    return ok(`Request sent. We’ll switch ${name} on and let you know.`);
  });
}
