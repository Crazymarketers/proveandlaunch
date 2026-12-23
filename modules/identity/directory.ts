/**
 * Identity directory: the identity module's exported read/write functions for businesses (tenants), users,
 * invitations and business profiles. Other modules (admin, business) call these instead of querying `identity.*`
 * tables themselves. Every function takes the caller's `Queryable`, so it runs in the caller's transaction and RLS
 * context.
 */

import "server-only";
import type { AssignableRole, BusinessRole, Role } from "./permissions";
import { jobsOf } from "./jobs";
import type { Queryable } from "@/shared/db/client";
import { readProducts, type Product, type Products } from "./entitlements";
import type { RunIntake } from "./run-intake";
import { readServices, type Service } from "./services";
import { readPartsOff, type PartKey } from "./parts";
import { AccountExists, isAccountClash } from "./errors";

/**
 * The identity module's tables (tenants, users, invitations) as functions other modules may call.
 * Each takes the caller's transaction, so a change and its audit entry still commit together.
 * Callers have already passed their own permission check.
 */

export type TenantStatus = "active" | "suspended" | "deleting" | "deleted";
/** A business as the platform sees it: plan, seats, status, product switches and lifecycle dates. */
export type TenantRecord = {
  id: string; slug: string; name: string; city: string; country: string; planKey: string | null; seats: number; status: TenantStatus;
  products: Products; renewsOn: Date | null; deleteAfter: Date | null; createdAt: Date;
};
/** A business plus its active user count and its owner, for console lists. */
export type TenantSummary = TenantRecord & { users: number; owner: { id: string; name: string; status: string } | null };

const TENANT_COLS = "id, slug, name, coalesce(city,'') city, coalesce(country,'') country, plan_key, seats, status, products, renews_on, delete_after, created_at";
type TenantRow = { id: string; slug: string; name: string; city: string; country: string; plan_key: string | null; seats: number; status: TenantStatus;
  products: unknown; renews_on: Date | null; delete_after: Date | null; created_at: Date };
const toTenant = (r: TenantRow): TenantRecord => ({ id: r.id, slug: r.slug, name: r.name, city: r.city, country: r.country, planKey: r.plan_key, seats: r.seats,
  status: r.status, products: readProducts(r.products), renewsOn: r.renews_on, deleteAfter: r.delete_after, createdAt: r.created_at });

/** Every business that isn't deleted, oldest first, with its seat count in use and its first owner. */
export async function listTenants(q: Queryable): Promise<TenantSummary[]> {
  const r = await q.query<TenantRow & { users: number; owner_id: string | null; owner_name: string | null; owner_status: string | null }>(`
    select t.id, t.slug, t.name, coalesce(t.city,'') city, coalesce(t.country,'') country, t.plan_key, t.seats, t.status, t.products, t.renews_on, t.delete_after, t.created_at,
      (select count(*)::int from identity.users u where u.tenant_id = t.id and u.status <> 'disabled') users,
      o.id owner_id, o.name owner_name, o.status owner_status
    from identity.tenants t
    left join lateral (select id, name, status from identity.users u where u.tenant_id = t.id and u.role = 'owner' order by u.created_at limit 1) o on true
    where t.status <> 'deleted' order by t.created_at`);
  return r.rows.map((x) => ({ ...toTenant(x), users: x.users, owner: x.owner_id ? { id: x.owner_id, name: x.owner_name!, status: x.owner_status! } : null }));
}

/** One business by id, or null when it doesn't exist or RLS hides it. */
export async function getTenant(q: Queryable, id: string): Promise<TenantRecord | null> {
  const r = await q.query<TenantRow>(`select ${TENANT_COLS} from identity.tenants where id = $1`, [id]);
  return r.rows[0] ? toTenant(r.rows[0]) : null;
}

/** Names for display, including deleted businesses (old audit and ledger lines still name them). */
export async function tenantNames(q: Queryable, ids: (string | null | undefined)[]): Promise<Map<string, string>> {
  const list = [...new Set(ids.filter((x): x is string => !!x))];
  if (!list.length) return new Map();
  const r = await q.query<{ id: string; name: string }>("select id, name from identity.tenants where id = any($1::uuid[])", [list]);
  return new Map(r.rows.map((x) => [x.id, x.name]));
}

/** The business fields admin and billing may change. Column names come from a fixed map, never from input. */
export type TenantPatch = Partial<{ products: Products; status: TenantStatus; suspendedAt: Date | null; deleteAfter: Date | null; planKey: string; planId: string; seats: number }>;
const PATCH_COLS: Record<keyof TenantPatch, string> = { products: "products", status: "status", suspendedAt: "suspended_at", deleteAfter: "delete_after", planKey: "plan_key", planId: "plan_id", seats: "seats" };
/** Updates the given business fields; undefined fields are left alone. */
export async function updateTenant(q: Queryable, id: string, patch: TenantPatch): Promise<void> {
  const keys = (Object.keys(patch) as (keyof TenantPatch)[]).filter((k) => patch[k] !== undefined);
  if (!keys.length) return;
  // Column names come from the fixed map above, never from input.
  await q.query(`update identity.tenants set ${keys.map((k, i) => `${PATCH_COLS[k]} = $${i + 2}`).join(", ")} where id = $1`, [id, ...keys.map((k) => patch[k])]);
}

/** Whether another live business already uses this name (case-insensitive). */
export async function tenantNameTaken(q: Queryable, name: string): Promise<boolean> {
  return !!(await q.query("select 1 from identity.tenants where lower(name) = lower($1) and status <> 'deleted'", [name])).rowCount;
}
/**
 * Whether any account on the platform uses this email. Asks a security-definer function, because RLS hides other
 * businesses' people.
 */
export async function emailTaken(q: Queryable, email: string): Promise<boolean> {
  // Asks the database directly: under a business's context RLS hides other businesses' people.
  return (await q.query<{ t: boolean }>("select identity.email_in_use($1) t", [email])).rows[0].t;
}

/**
 * A new business with its owner invited (they set their own password and MFA when they accept). Returns the business id.
 * Throws AccountExists when the owner's mailbox got an account after the caller's emailTaken check.
 */
export async function createTenantWithOwner(q: Queryable, t: { name: string; slug: string; website: string | null; country: string; industry: string | null;
  planKey: string; planId: string; seats: number; products: Products; runIntake?: RunIntake | null; owner: { name: string; email: string }; inviteTokenHash: string; invitedBy: string }): Promise<string> {
  const id = (await q.query<{ id: string }>(`insert into identity.tenants(name, slug, website, country, industry, plan_key, plan_id, seats, products, run_intake)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`, [t.name, t.slug, t.website, t.country, t.industry, t.planKey, t.planId, t.seats, t.products,
      t.products.run && t.runIntake ? t.runIntake : null])).rows[0].id;
  await q.query("insert into identity.users(tenant_id, email, name, role, password_hash, status) values ($1,$2,$3,'owner','!invited','invited')", [id, t.owner.email, t.owner.name])
    .catch((e) => { throw isAccountClash(e) ? new AccountExists() : e; });
  await q.query("insert into identity.invitations(tenant_id, email, role, token_hash, invited_by, expires_at) values ($1,$2,'owner',$3,$4, now() + interval '7 days')",
    [id, t.owner.email, t.inviteTokenHash, t.invitedBy]);
  return id;
}

/** How many of a business's users take a seat (everyone not disabled). */
export async function seatsInUse(q: Queryable, tenantId: string): Promise<number> {
  return (await q.query<{ n: number }>("select count(*)::int n from identity.users where tenant_id = $1 and status <> 'disabled'", [tenantId])).rows[0].n;
}

/**
 * A user as other modules see them: role, business, status, MFA and last sign-in. Never the email or password hash.
 */
/** One person. `services` is what the owner gave them (migration 0090); null means no limit. `partsOff` is what the owner switched off (0125). */
export type UserRecord = { id: string; name: string; role: string; tenantId: string | null; status: string; mfa: boolean; lastLoginAt: Date | null; services: readonly Service[] | null; partsOff: string[];
  /** Every role they hold, main one first (./jobs, migration 0125). */
  jobs: readonly Role[] };
type UserRow = { id: string; name: string; role: string; tenant_id: string | null; status: string; mfa_enabled: boolean; last_login_at: Date | null; services: string[] | null; parts_off: string[] | null; also_roles: string[] | null };
const toUser = (u: UserRow): UserRecord => ({ id: u.id, name: u.name, role: u.role, tenantId: u.tenant_id, status: u.status, mfa: u.mfa_enabled, lastLoginAt: u.last_login_at,
  services: readServices(u.services), partsOff: readPartsOff(u.parts_off), jobs: jobsOf(u.role as Role, u.also_roles) });
const USER_COLS = "id, name, role, tenant_id, status, mfa_enabled, last_login_at, services, parts_off, also_roles";

/** A business's people, owners first. */
export async function listPeople(q: Queryable, tenantId: string): Promise<UserRecord[]> {
  return (await q.query<UserRow>(`select ${USER_COLS} from identity.users where tenant_id = $1 order by (role = 'owner') desc, status, name`, [tenantId])).rows.map(toUser);
}
/** One user by id, or null. */
export async function getUser(q: Queryable, id: string): Promise<UserRecord | null> {
  const r = await q.query<UserRow>(`select ${USER_COLS} from identity.users where id = $1`, [id]);
  return r.rows[0] ? toUser(r.rows[0]) : null;
}
/** A business's owners, oldest first. */
export async function listOwners(q: Queryable, tenantId: string): Promise<{ id: string; name: string }[]> {
  return (await q.query<{ id: string; name: string }>("select id, name from identity.users where tenant_id = $1 and role = 'owner' order by created_at", [tenantId])).rows;
}
/** First owner's name per business. */
export async function ownerNames(q: Queryable, tenantIds: string[]): Promise<Map<string, string>> {
  const list = [...new Set(tenantIds)];
  if (!list.length) return new Map();
  const r = await q.query<{ tenant_id: string; name: string }>(
    "select distinct on (tenant_id) tenant_id, name from identity.users where tenant_id = any($1::uuid[]) and role = 'owner' order by tenant_id, created_at", [list]);
  return new Map(r.rows.map((x) => [x.tenant_id, x.name]));
}
/** Display names for a set of user ids, for activity feeds and audit views. */
export async function userNames(q: Queryable, ids: (string | null | undefined)[]): Promise<Map<string, string>> {
  const list = [...new Set(ids.filter((x): x is string => !!x))];
  if (!list.length) return new Map();
  const r = await q.query<{ id: string; name: string }>("select id, name from identity.users where id = any($1::uuid[])", [list]);
  return new Map(r.rows.map((x) => [x.id, x.name]));
}
/** Escapes LIKE wildcards so a search for "%" or "_" matches those characters, not everything. */
const likeText = (s: string) => `%${s.replace(/[\\%_]/g, (c) => "\\" + c)}%`;
/** Ids of people whose name contains the text (case ignored), at most `limit`. For the console's audit search. */
export async function userIdsByName(q: Queryable, text: string, limit = 500): Promise<string[]> {
  if (!text.trim()) return [];
  return (await q.query<{ id: string }>("select id from identity.users where name ilike $1 escape '\\' limit $2", [likeText(text.trim()), limit])).rows.map((r) => r.id);
}
/** Ids of businesses whose name contains the text (case ignored), at most `limit`. For the console's audit search. */
export async function tenantIdsByName(q: Queryable, text: string, limit = 500): Promise<string[]> {
  if (!text.trim()) return [];
  return (await q.query<{ id: string }>("select id from identity.tenants where name ilike $1 escape '\\' limit $2", [likeText(text.trim()), limit])).rows.map((r) => r.id);
}
/**
 * Sets the services an owner gave someone (null: no limit). Callers check team.manage and that the person is in their
 * business and isn't an owner or themselves; the database checks the same (identity.guard_services, migration 0090).
 */
export async function setServices(q: Queryable, userId: string, services: readonly Service[] | null): Promise<void> {
  await q.query("update identity.users set services = $2 where id = $1", [userId, services ? [...services] : null]);
}
/**
 * Sets the parts an owner switched off for someone (null: none). Callers check team.manage as for {@link setServices};
 * the database checks the same (identity.guard_parts, migration 0125).
 */
export async function setPersonParts(q: Queryable, userId: string, off: readonly PartKey[] | null): Promise<void> {
  await q.query("update identity.users set parts_off = $2 where id = $1", [userId, off?.length ? [...off] : null]);
}
/**
 * Sets the other roles someone holds beside their main one (./jobs). Callers check team.manage as for {@link setServices};
 * the database checks the same and refuses owners (identity.guard_parts, migration 0125).
 */
export async function setAlsoRoles(q: Queryable, userId: string, roles: readonly AssignableRole[]): Promise<void> {
  await q.query("update identity.users set also_roles = $2 where id = $1", [userId, roles.length ? [...roles] : null]);
}
/** Callers must check canAssignRole first. */
export async function setRole(q: Queryable, userId: string, role: BusinessRole): Promise<void> {
  await q.query("update identity.users set role = $2 where id = $1", [userId, role]);
}

// ---------- Phase 2: a business running its own team and settings ----------

/** An open invitation to join a business. */
export type Invitation = { id: string; tenantId: string; email: string; name: string; role: string; invitedBy: string; expiresAt: Date; createdAt: Date };
type InviteRow = { id: string; tenant_id: string; email: string; name: string | null; role: string; invited_by: string; expires_at: Date; created_at: Date };
const toInvite = (r: InviteRow): Invitation => ({ id: r.id, tenantId: r.tenant_id, email: r.email, name: r.name ?? r.email.split("@")[0], role: r.role,
  invitedBy: r.invited_by, expiresAt: r.expires_at, createdAt: r.created_at });

/** Invitations still waiting to be accepted (expired ones included, so the owner can resend them). */
export async function pendingInvitations(q: Queryable, tenantId: string): Promise<Invitation[]> {
  const r = await q.query<InviteRow>(`select i.id, i.tenant_id, i.email::text, i.name, i.role, i.invited_by, i.expires_at, i.created_at from identity.invitations i
    where i.tenant_id = $1 and i.accepted_at is null and i.revoked_at is null
      and not exists (select 1 from identity.users u where u.email = i.email and u.status = 'active')
    order by i.created_at`, [tenantId]);
  return r.rows.map(toInvite);
}
/** One open (not yet accepted) invitation by id. */
export async function getInvitation(q: Queryable, id: string): Promise<Invitation | null> {
  const r = await q.query<InviteRow>("select id, tenant_id, email::text, name, role, invited_by, expires_at, created_at from identity.invitations where id = $1 and accepted_at is null", [id]);
  return r.rows[0] ? toInvite(r.rows[0]) : null;
}
/** Stores a new invitation. Only the token's hash is stored; owners cannot be invited this way. */
export async function createInvitation(q: Queryable, i: { tenantId: string; email: string; name: string; role: Exclude<BusinessRole, "owner">; tokenHash: string; invitedBy: string; days: number }): Promise<string> {
  return (await q.query<{ id: string }>(`insert into identity.invitations(tenant_id, email, name, role, token_hash, invited_by, expires_at)
    values ($1, lower($2)::citext, $3, $4, $5, $6, now() + make_interval(days => $7)) returning id`,
    [i.tenantId, i.email, i.name, i.role, i.tokenHash, i.invitedBy, i.days])).rows[0].id;
}
/** A fresh link: the old one stops working. */
export async function refreshInvitation(q: Queryable, id: string, tokenHash: string, days: number): Promise<void> {
  await q.query("update identity.invitations set token_hash = $2, expires_at = now() + make_interval(days => $3) where id = $1 and accepted_at is null", [id, tokenHash, days]);
}
/** Withdraws (or restores) an invitation that hasn't been accepted. Returns false if there was nothing to change. */
export async function setInvitationRevoked(q: Queryable, id: string, revoked: boolean): Promise<boolean> {
  return !!(await q.query(`update identity.invitations set revoked_at = ${revoked ? "now()" : "null"} where id = $1 and accepted_at is null`, [id])).rowCount;
}
/** Is this email already on the team (a person or a waiting invitation)? */
export async function onTeam(q: Queryable, tenantId: string, email: string): Promise<boolean> {
  return !!(await q.query(`select 1 from identity.users where tenant_id = $1 and email = lower($2)::citext and status <> 'disabled'
    union all select 1 from identity.invitations where tenant_id = $1 and email = lower($2)::citext and accepted_at is null and revoked_at is null and expires_at > now()`,
    [tenantId, email])).rowCount;
}
/** A user's email, for sending them platform mail. Keep it server-side. */
export async function userEmail(q: Queryable, id: string): Promise<string | null> {
  return (await q.query<{ email: string }>("select email::text from identity.users where id = $1", [id])).rows[0]?.email ?? null;
}
/**
 * The address a person may send email as through their company's account: their sign-in email, only when they proved it
 * (sign-up, an accepted invitation or a reset by email link; not a login an owner typed in). null otherwise (0067).
 */
export async function verifiedSendAddress(q: Queryable, id: string): Promise<string | null> {
  return (await q.query<{ email: string }>("select email::text from identity.users where id = $1 and email_verified", [id])).rows[0]?.email ?? null;
}
/** Emails for many people in one query (no query per person). */
export async function userEmails(q: Queryable, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const r = await q.query<{ id: string; email: string }>("select id, email::text from identity.users where id = any($1::uuid[])", [ids]);
  return new Map(r.rows.map((x) => [x.id, x.email]));
}
/** Enables or disables a user's account. */
export async function setUserStatus(q: Queryable, id: string, status: "active" | "disabled"): Promise<void> {
  await q.query("update identity.users set status = $2 where id = $1", [id, status]);
}
/** People and live invitations together, the way the Team screen counts seats. */
export async function seatsTaken(q: Queryable, tenantId: string): Promise<number> {
  return (await seatsInUse(q, tenantId)) + (await pendingInvitations(q, tenantId)).filter((i) => i.expiresAt > new Date()).length;
}

/** The business's own settings: name, website, industry and security rules (MFA, allowed domain, session length). */
export type TenantProfile = { name: string; website: string; industry: string; requireMfa: boolean; allowedDomain: string; sessionHours: number;
  closingRequestedAt: Date | null; createdAt: Date };
/** A business's profile settings, or null. */
export async function getProfile(q: Queryable, tenantId: string): Promise<TenantProfile | null> {
  const r = await q.query<{ name: string; website: string | null; industry: string | null; require_mfa: boolean; allowed_domain: string | null; session_hours: number;
    closing_requested_at: Date | null; created_at: Date }>(
    "select name, website, industry, require_mfa, allowed_domain, session_hours, closing_requested_at, created_at from identity.tenants where id = $1", [tenantId]);
  const t = r.rows[0];
  return t ? { name: t.name, website: t.website ?? "", industry: t.industry ?? "", requireMfa: t.require_mfa, allowedDomain: t.allowed_domain ?? "",
    sessionHours: t.session_hours, closingRequestedAt: t.closing_requested_at, createdAt: t.created_at } : null;
}
type ProfilePatch = Partial<{ name: string; website: string | null; industry: string | null; requireMfa: boolean; allowedDomain: string | null; sessionHours: number; closingRequestedAt: Date }>;
const PROFILE_COLS: Record<keyof ProfilePatch, string> = { name: "name", website: "website", industry: "industry", requireMfa: "require_mfa",
  allowedDomain: "allowed_domain", sessionHours: "session_hours", closingRequestedAt: "closing_requested_at" };
/** Updates the given profile fields. Column names come from a fixed map, never from input. */
export async function updateProfile(q: Queryable, tenantId: string, patch: ProfilePatch): Promise<void> {
  const keys = (Object.keys(patch) as (keyof ProfilePatch)[]).filter((k) => patch[k] !== undefined);
  if (!keys.length) return;
  // Column names come from the fixed map above, never from input.
  await q.query(`update identity.tenants set ${keys.map((k, i) => `${PROFILE_COLS[k]} = $${i + 2}`).join(", ")} where id = $1`, [tenantId, ...keys.map((k) => patch[k])]);
}
/** Name check across all businesses, ignoring this one. RLS hides other businesses from a member, so the database answers it. */
export async function nameTakenByOther(q: Queryable, tenantId: string, name: string): Promise<boolean> {
  return (await q.query<{ t: boolean }>("select identity.tenant_name_taken($1, $2) t", [name, tenantId])).rows[0].t;
}

// ---------- Products: Run intake and asking for another product (migration 0068) ----------

/** The industry and result a business chose for Run, if any. */
export async function getRunIntake(q: Queryable, tenantId: string): Promise<RunIntake | null> {
  const r = await q.query<{ run_intake: RunIntake | null }>("select run_intake from identity.tenants where id = $1", [tenantId]);
  return r.rows[0]?.run_intake ?? null;
}
/** Saves (or clears) the business's Run industry and result. Values are checked by the caller against the catalogue. */
export async function setRunIntake(q: Queryable, tenantId: string, intake: RunIntake | null): Promise<void> {
  await q.query("update identity.tenants set run_intake = $2 where id = $1", [tenantId, intake]);
}

/** A business asking for another product. */
export type ProductRequest = { id: string; tenantId: string; product: Product; status: "pending" | "approved" | "declined"; requestedBy: string; requestedAt: Date; decidedAt: Date | null };
type PRRow = { id: string; tenant_id: string; product: Product; status: ProductRequest["status"]; requested_by: string; requested_at: Date; decided_at: Date | null };
const toPR = (r: PRRow): ProductRequest => ({ id: r.id, tenantId: r.tenant_id, product: r.product, status: r.status, requestedBy: r.requested_by, requestedAt: r.requested_at, decidedAt: r.decided_at });

/** Records a pending request (one per product at a time). Returns null when one is already waiting. */
export async function createProductRequest(q: Queryable, tenantId: string, product: Product, requestedBy: string): Promise<string | null> {
  const r = await q.query<{ id: string }>(`insert into identity.product_requests(tenant_id, product, requested_by) values ($1,$2,$3)
    on conflict (tenant_id, product) where status = 'pending' do nothing returning id`, [tenantId, product, requestedBy]);
  return r.rows[0]?.id ?? null;
}
/** Pending requests: one business's (in its own context), or every business's (platform context, when tenantId is omitted). */
export async function pendingProductRequests(q: Queryable, tenantId?: string): Promise<ProductRequest[]> {
  const r = tenantId
    ? await q.query<PRRow>("select * from identity.product_requests where status = 'pending' and tenant_id = $1 order by requested_at", [tenantId])
    : await q.query<PRRow>("select * from identity.product_requests where status = 'pending' order by requested_at");
  return r.rows.map(toPR);
}
/** One request, by id. */
export async function getProductRequest(q: Queryable, id: string): Promise<ProductRequest | null> {
  const r = await q.query<PRRow>("select * from identity.product_requests where id = $1", [id]);
  return r.rows[0] ? toPR(r.rows[0]) : null;
}
/** Approves or declines a pending request (platform only; RLS refuses anyone else). False when it was no longer pending. */
export async function decideProductRequest(q: Queryable, id: string, approve: boolean, decidedBy: string): Promise<boolean> {
  const r = await q.query("update identity.product_requests set status = $2, decided_by = $3, decided_at = now() where id = $1 and status = 'pending'",
    [id, approve ? "approved" : "declined", decidedBy]);
  return (r.rowCount ?? 0) > 0;
}
/** Marks any pending request for a product as approved once the platform turns that product on another way. */
export async function settleProductRequests(q: Queryable, tenantId: string, product: Product, decidedBy: string): Promise<void> {
  await q.query("update identity.product_requests set status = 'approved', decided_by = $3, decided_at = now() where tenant_id = $1 and product = $2 and status = 'pending'",
    [tenantId, product, decidedBy]);
}

/**
 * What a person's SMS username is made from (migration 0106): their platform username if they have one, else the part
 * of their email before the @. Null when the person isn't in this business. Only these two fields leave identity.
 */
export async function smsNameSource(q: Queryable, tenantId: string, userId: string): Promise<{ username: string | null; email: string } | null> {
  return (await q.query<{ username: string | null; email: string }>(
    "select username, email from identity.users where id = $1 and tenant_id = $2", [userId, tenantId])).rows[0] ?? null;
}
