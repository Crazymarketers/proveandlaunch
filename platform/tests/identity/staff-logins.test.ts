import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as B from "@/platform/business/commands";
import * as C from "@/platform/admin/commands";
import { ForbiddenError } from "@/platform/identity/errors";
import { signIn, completePasswordChange, beginMfaEnrollment, confirmMfa } from "@/platform/identity/login";
import { getSession } from "@/platform/identity/sessions";
import { generateTempPassword, parseLogin, TEMP_PASSWORD_DAYS } from "@/platform/identity/staff-logins";
import { totpAt } from "@/platform/identity/totp";
import { LOCK } from "@/shared/security/rate-limit";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser, seedPriceBook } from "../../../tests/helpers/fixtures";
import type { Actor } from "@/platform/identity/permissions";

/**
 * Logins made directly by a business owner (their own staff) or by platform staff (any business, and other platform staff),
 * with a temporary password the person must change at first sign-in. Isolation and permission cases come first.
 */
const meta = { ip: "203.0.113.31", userAgent: "vitest" };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const uname = () => `rep.${randomUUID().slice(0, 8)}`;
const mail = () => `p-${randomUUID().slice(0, 8)}@team.test`;
const ip = () => `198.51.100.${Math.floor(Math.random() * 250)}`;
const NEW_PW = "a brand new long passphrase 42";
const STAFF = process.env.STAFF_EMAIL_DOMAIN ?? "platform.example";

let a: string, b: string, ownerA: Actor, ownerB: Actor, salesA: Actor, mktA: Actor, admin: Actor;

async function business(label: string) {
  const t = await makeTenant(`${label} ${randomUUID().slice(0, 4)}`);
  await db("update identity.tenants set plan_key = 'starter', seats = 15 where id = $1", [t]);
  return t;
}

beforeAll(async () => {
  await seedPriceBook();
  a = await business("Alpha Logins");
  b = await business("Bravo Logins");
  ownerA = { userId: await makeUser(a, "owner", mail()), tenantId: a, role: "owner" };
  ownerB = { userId: await makeUser(b, "owner", mail()), tenantId: b, role: "owner" };
  salesA = { userId: await makeUser(a, "sales", mail()), tenantId: a, role: "sales" };
  mktA = { userId: await makeUser(a, "marketing_lead", mail()), tenantId: a, role: "marketing_lead" };
  admin = { userId: await makeUser(null, "super_admin", `admin-${randomUUID().slice(0, 6)}@${STAFF}`), tenantId: null, role: "super_admin" };
});

describe("tenant isolation and permissions (checked first)", () => {
  it("refuses anyone but the owner on the server, before touching data", async () => {
    await expect(B.createMemberLogin(salesA, meta, { name: "X", login: uname(), role: "sales" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(B.createMemberLogin(mktA, meta, { name: "X", login: uname(), role: "sales" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(C.createBusinessLogin(ownerA, meta, { tenantId: a, name: "X", login: uname(), role: "sales", reason: "x" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(C.createStaffLogin(ownerA, meta, { name: "X", email: `x@${STAFF}`, reason: "x" })).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("an owner's new login always lands in their own business", async () => {
    const r = await B.createMemberLogin(ownerB, meta, { name: "Bea", login: uname(), role: "sales" });
    expect(r.ok).toBe(true);
    const id = String(r.ok && r.data?.id);
    const row = (await db<{ tenant_id: string }>("select tenant_id from identity.users where id = $1", [id]))[0];
    expect(row.tenant_id).toBe(b);
    // Owner A can't see or manage it.
    expect(await B.resetAccess(ownerA, meta, { id })).toEqual({ ok: false, error: "That person isn’t in your business." });
  });

  it("the database refuses a login written into another business", async () => {
    await expect(withTenant({ tenantId: a, userId: ownerA.userId, role: "owner" }, (q) =>
      q.query("insert into identity.users(tenant_id, email, name, role, password_hash, status) values ($1, $2, 'Sneaky', 'sales', 'x', 'active')", [b, mail()]))).rejects.toThrow();
  });

  it("the database refuses logins written by anyone but an owner or platform staff", async () => {
    for (const who of [salesA, mktA]) {
      await expect(withTenant({ tenantId: a, userId: who.userId, role: who.role as "sales" }, (q) =>
        q.query("insert into identity.users(tenant_id, email, name, role, password_hash, status) values ($1, $2, 'Sneaky', 'sales', 'x', 'active')", [a, mail()]))).rejects.toThrow(/owner/i);
    }
  });

  it("an owner can't make an owner or platform staff, in the app or in the database", async () => {
    expect(await B.createMemberLogin(ownerA, meta, { name: "X", login: uname(), role: "owner" as never })).toMatchObject({ ok: false, field: "role" });
    await expect(withTenant({ tenantId: a, userId: ownerA.userId, role: "owner" }, (q) =>
      q.query("insert into identity.users(tenant_id, email, name, role, password_hash, status) values ($1, $2, 'Boss', 'owner', 'x', 'active')", [a, mail()]))).rejects.toThrow(/owner/i);
  });

  it("a username or email is unique across every business, without saying whose it is", async () => {
    const login = uname();
    expect((await B.createMemberLogin(ownerB, meta, { name: "First", login, role: "sales" })).ok).toBe(true);
    const r = await B.createMemberLogin(ownerA, meta, { name: "Second", login: login.toUpperCase(), role: "sales" });
    expect(r).toMatchObject({ ok: false, field: "login" });
    expect(r.ok === false && r.error).not.toMatch(/Bravo/);
    const taken = await db<{ email: string }>("select email::text from identity.users where id = $1", [ownerB.userId]);
    expect(await B.createMemberLogin(ownerA, meta, { name: "Third", login: taken[0].email, role: "sales" })).toMatchObject({ ok: false, field: "login" });
  });
});

describe("an owner creates a login for their staff", () => {
  it("generates a temporary password, shows it once, stores only a hash and audits without it", async () => {
    const login = uname();
    const r = await B.createMemberLogin(ownerA, meta, { name: "Rita Rep", login, role: "sales" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const pw = String(r.data?.password);
    expect(pw.length).toBeGreaterThanOrEqual(12);
    expect(r.data?.login).toBe(login);
    const u = (await db<{ password_hash: string; must_change_password: boolean; temp_password_expires_at: Date; status: string; role: string; username: string }>(
      "select password_hash, must_change_password, temp_password_expires_at, status, role, username::text from identity.users where id = $1", [r.data?.id]))[0];
    expect(u).toMatchObject({ must_change_password: true, status: "active", role: "sales", username: login });
    expect(u.password_hash.startsWith("$argon2id$")).toBe(true);
    expect(u.password_hash).not.toContain(pw);
    const days = (new Date(u.temp_password_expires_at).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(TEMP_PASSWORD_DAYS - 0.01);
    expect(days).toBeLessThanOrEqual(TEMP_PASSWORD_DAYS);
    const audit = (await db<{ tenant_id: string; actor_user_id: string; metadata: unknown; target_id: string }>(
      "select * from platform.audit_log where action = 'team.login_created' and target_id = $1", [r.data?.id]))[0];
    expect(audit).toMatchObject({ tenant_id: a, actor_user_id: ownerA.userId });
    expect(JSON.stringify(audit)).not.toContain(pw);
  });

  it("uses the owner's own temporary password when it's strong enough, and doesn't send it back", async () => {
    expect(await B.createMemberLogin(ownerA, meta, { name: "Short", login: uname(), role: "sales", password: "short" })).toMatchObject({ ok: false, field: "password" });
    const r = await B.createMemberLogin(ownerA, meta, { name: "Mo", login: mail(), role: "marketing_member", password: "owner picked this one 7" });
    expect(r.ok).toBe(true);
    expect(r.ok && r.data?.password).toBeUndefined();
  });

  it("replaces an invite still waiting for the same email", async () => {
    const email = mail();
    expect((await B.inviteMember(ownerA, meta, { name: "Ivy", email, role: "sales" })).ok).toBe(true);
    const r = await B.createMemberLogin(ownerA, meta, { name: "Ivy", login: email, role: "sales" });
    expect(r.ok).toBe(true);
    expect((await db("select 1 from identity.invitations where tenant_id = $1 and email = $2 and accepted_at is null", [a, email])).length).toBe(0);
  });

  it("checks the name, the role, the email domain rule and seats", async () => {
    expect(await B.createMemberLogin(ownerA, meta, { name: "", login: uname(), role: "sales" })).toMatchObject({ ok: false, field: "name" });
    expect(await B.createMemberLogin(ownerA, meta, { name: "X", login: "a b", role: "sales" })).toMatchObject({ ok: false, field: "login" });
    expect(await B.createMemberLogin(ownerA, meta, { name: "X", login: "x@reserved.invalid", role: "sales" })).toMatchObject({ ok: false, field: "login" });
    const t = await business("Tiny Logins");
    const o: Actor = { userId: await makeUser(t, "owner", mail()), tenantId: t, role: "owner" };
    await db("update identity.tenants set seats = 1 where id = $1", [t]);
    expect(await B.createMemberLogin(o, meta, { name: "X", login: uname(), role: "sales" })).toMatchObject({ ok: false, field: "login" });
    await db("update identity.tenants set seats = 5 where id = $1", [t]);
    await db("update identity.tenants set allowed_domain = 'tiny.test' where id = $1", [t]);
    expect(await B.createMemberLogin(o, meta, { name: "X", login: mail(), role: "sales" })).toMatchObject({ ok: false, field: "login" });
    // A username has no email, so the domain rule doesn't apply to it.
    expect((await B.createMemberLogin(o, meta, { name: "X", login: uname(), role: "sales" })).ok).toBe(true);
  });
});

describe("first sign-in with a temporary password", () => {
  async function made(role: "sales" | "marketing_lead" = "sales") {
    const login = uname();
    const r = await B.createMemberLogin(ownerA, meta, { name: "New Starter", login, role });
    if (!r.ok) throw new Error(r.error);
    return { login, pw: String(r.data?.password), id: String(r.data?.id) };
  }

  it("signs in by username and must choose a new password before getting a session", async () => {
    const m = await made();
    const r = await signIn({ email: m.login.toUpperCase(), password: m.pw, ip: ip(), ua: "vitest", audience: "business" });
    expect(r.status).toBe("password_change_required");
    if (r.status !== "password_change_required") return;
    expect(await getSession(r.pendingToken)).toBeNull();

    expect(await completePasswordChange(r.pendingToken, "short", { ip: meta.ip, ua: "vitest" })).toMatchObject({ status: "invalid" });
    expect(await completePasswordChange(r.pendingToken, m.pw, { ip: meta.ip, ua: "vitest" })).toMatchObject({ status: "invalid" });
    const done = await completePasswordChange(r.pendingToken, NEW_PW, { ip: meta.ip, ua: "vitest" });
    expect(done.status).toBe("ok");
    if (done.status !== "ok") return;
    expect(await getSession(done.token)).toMatchObject({ userId: m.id, role: "sales" });
    expect(await getSession(r.pendingToken)).toBeNull();
    // The pending token can't be used twice.
    expect(await completePasswordChange(r.pendingToken, NEW_PW + "!", { ip: meta.ip, ua: "vitest" })).toMatchObject({ status: "expired" });

    const u = (await db<{ must_change_password: boolean; temp_password_expires_at: Date | null }>("select must_change_password, temp_password_expires_at from identity.users where id = $1", [m.id]))[0];
    expect(u).toEqual({ must_change_password: false, temp_password_expires_at: null });
    expect(await signIn({ email: m.login, password: m.pw, ip: ip(), ua: "vitest" })).toEqual({ status: "invalid" });
    expect((await signIn({ email: m.login, password: NEW_PW, ip: ip(), ua: "vitest" })).status).toBe("ok");
    expect((await db("select 1 from platform.audit_log where action = 'auth.password_changed' and actor_user_id = $1", [m.id])).length).toBe(1);
  });

  it("refuses an expired temporary password", async () => {
    const m = await made();
    await db("update identity.users set temp_password_expires_at = now() - interval '1 minute' where id = $1", [m.id]);
    expect(await signIn({ email: m.login, password: m.pw, ip: ip(), ua: "vitest" })).toEqual({ status: "temp_expired" });
  });

  it("keeps the lockout: five wrong passwords for a username pause it", async () => {
    const m = await made();
    const from = ip();
    for (let i = 0; i < LOCK.maxPerPair; i++) await signIn({ email: m.login, password: "wrong password " + i, ip: from, ua: "vitest" });
    expect((await signIn({ email: m.login, password: m.pw, ip: from, ua: "vitest" })).status).toBe("locked");
  });

  it("a username can't be used on the staff sign-in page", async () => {
    const m = await made();
    expect(await signIn({ email: m.login, password: m.pw, ip: ip(), ua: "vitest", audience: "staff" })).toEqual({ status: "invalid" });
  });

  it("an owner can't reset a co-owner who signs in with a username (only platform staff can; security review L4)", async () => {
    const { NO_EMAIL_DOMAIN } = await import("@/platform/identity/staff-logins");
    const coOwner = await makeUser(a, "owner", `co.${randomUUID().slice(0, 6)}@${NO_EMAIL_DOMAIN}`);
    const r = await B.resetAccess(ownerA, meta, { id: coOwner });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(/Prove and Launch support/);
    expect(await db("select 1 from platform.audit_log where action = 'team.access_reset' and target_id = $1", [coOwner])).toHaveLength(0);
  });

  it("an owner's reset gives a username login a new temporary password and signs them out", async () => {
    const m = await made();
    const first = await signIn({ email: m.login, password: m.pw, ip: ip(), ua: "vitest" });
    if (first.status !== "password_change_required") throw new Error(first.status);
    const done = await completePasswordChange(first.pendingToken, NEW_PW, { ip: meta.ip, ua: "vitest" });
    if (done.status !== "ok") throw new Error(done.status);
    const r = await B.resetAccess(ownerA, meta, { id: m.id });
    expect(r.ok).toBe(true);
    const pw = String(r.ok && r.data?.password);
    expect(pw.length).toBeGreaterThanOrEqual(12);
    expect(await getSession(done.token)).toBeNull();
    expect((await signIn({ email: m.login, password: pw, ip: ip(), ua: "vitest" })).status).toBe("password_change_required");
    const audit = (await db("select * from platform.audit_log where action = 'team.access_reset' and target_id = $1", [m.id]))[0];
    expect(JSON.stringify(audit)).not.toContain(pw);
  });
});

describe("platform staff create logins", () => {
  it("creates an owner for a business; MFA comes first, then the new password", async () => {
    const t = await business("Console Logins");
    const email = mail();
    const r = await C.createBusinessLogin(admin, meta, { tenantId: t, name: "Olu Owner", login: email, role: "owner", reason: "Owner can't get the invite email" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const audit = (await db<{ tenant_id: string; actor_role: string; reason: string }>("select * from platform.audit_log where action = 'team.login_created' and target_id = $1", [r.data?.id]))[0];
    expect(audit).toMatchObject({ tenant_id: t, actor_role: "super_admin", reason: "Owner can't get the invite email" });

    const s = await signIn({ email, password: String(r.data?.password), ip: ip(), ua: "vitest", audience: "business" });
    expect(s.status).toBe("mfa_setup_required");
    if (s.status !== "mfa_setup_required") return;
    const { secret } = await beginMfaEnrollment(String(r.data?.id));
    const m = await confirmMfa(String(r.data?.id), s.pendingToken, totpAt(secret, Date.now()));
    expect(m.status).toBe("password_change_required");
    if (m.status !== "password_change_required") return;
    expect(m.recoveryCodes?.length).toBe(8);
    expect(await getSession(m.pendingToken)).toBeNull();
    const done = await completePasswordChange(m.pendingToken, NEW_PW, { ip: meta.ip, ua: "vitest" });
    expect(done.status).toBe("ok");
    if (done.status === "ok") expect(await getSession(done.token)).toMatchObject({ role: "owner", tenantId: t });
  });

  it("turns a console-invited owner who never got the email into a working login", async () => {
    const t = await business("Waiting Owner");
    const email = mail();
    await db("insert into identity.users(tenant_id, email, name, role, password_hash, status) values ($1,$2,'Wale','owner','!invited','invited')", [t, email]);
    await db("insert into identity.invitations(tenant_id, email, role, token_hash, invited_by, expires_at) values ($1,$2,'owner',$3,$4, now() + interval '7 days')", [t, email, randomUUID(), admin.userId]);
    const r = await C.createBusinessLogin(admin, meta, { tenantId: t, name: "Wale Owner", login: email, role: "owner", reason: "Invite never arrived" });
    expect(r.ok).toBe(true);
    const rows = await db<{ status: string; must_change_password: boolean }>("select status, must_change_password from identity.users where tenant_id = $1 and email = $2", [t, email]);
    expect(rows).toEqual([{ status: "active", must_change_password: true }]);
    expect((await db("select 1 from identity.invitations where tenant_id = $1 and accepted_at is null", [t])).length).toBe(0);
    expect(await C.createBusinessLogin(admin, meta, { tenantId: t, name: "Rex", login: uname(), role: "owner", reason: "x" })).toMatchObject({ ok: false });
    // The business has its owner now; a second one goes through Change owner instead.
    expect(await C.createBusinessLogin(admin, meta, { tenantId: t, name: "Rex", login: mail(), role: "owner", reason: "x" })).toMatchObject({ ok: false, error: expect.stringMatching(/already has an owner/) });
  });

  it("needs a reason, a real business and a business role", async () => {
    expect((await C.createBusinessLogin(admin, meta, { tenantId: a, name: "X", login: uname(), role: "sales", reason: "" })).ok).toBe(false);
    expect((await C.createBusinessLogin(admin, meta, { tenantId: randomUUID(), name: "X", login: uname(), role: "sales", reason: "x" })).ok).toBe(false);
    expect((await C.createBusinessLogin(admin, meta, { tenantId: a, name: "X", login: uname(), role: "super_admin" as never, reason: "x" })).ok).toBe(false);
  });

  it("creates platform staff only with a staff email, and they set up MFA before changing the password", async () => {
    expect((await C.createStaffLogin(admin, meta, { name: "X", email: mail(), reason: "New hire" })).ok).toBe(false);
    expect((await C.createStaffLogin(admin, meta, { name: "X", email: "someone", reason: "New hire" })).ok).toBe(false);
    const email = `staff-${randomUUID().slice(0, 6)}@${STAFF}`;
    const r = await C.createStaffLogin(admin, meta, { name: "Sam Staff", email, reason: "New hire" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const u = (await db<{ role: string; tenant_id: string | null; must_change_password: boolean }>("select role, tenant_id, must_change_password from identity.users where id = $1", [r.data?.id]))[0];
    expect(u).toEqual({ role: "super_admin", tenant_id: null, must_change_password: true });
    expect((await db("select 1 from platform.audit_log where action = 'platform.staff_created' and target_id = $1 and tenant_id is null", [r.data?.id])).length).toBe(1);
    expect(await signIn({ email, password: String(r.data?.password), ip: ip(), ua: "vitest", audience: "business" })).toEqual({ status: "invalid" });
    expect((await signIn({ email, password: String(r.data?.password), ip: ip(), ua: "vitest", audience: "staff" })).status).toBe("mfa_setup_required");
  });
});

describe("helpers", () => {
  it("generates long, unguessable temporary passwords", () => {
    const seen = new Set(Array.from({ length: 50 }, () => generateTempPassword()));
    expect(seen.size).toBe(50);
    for (const p of seen) expect(p).toMatch(/^[a-z2-9]{4}(-[a-z2-9]{4}){3}$/);
  });

  it("reads a login as an email or a username", () => {
    expect(parseLogin(" Name@Biz.COM ")).toEqual({ kind: "email", value: "name@biz.com" });
    expect(parseLogin("Rita.Rep")).toEqual({ kind: "username", value: "rita.rep" });
    expect(parseLogin("ab")).toBeNull();
    expect(parseLogin("has space")).toBeNull();
    expect(parseLogin("x@y.invalid")).toBeNull();
  });
});
