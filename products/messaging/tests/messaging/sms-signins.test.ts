import { describe, it, expect, beforeAll } from "vitest";
import { Client } from "pg";
import { randomBytes } from "node:crypto";
import * as M from "@/products/messaging/messaging";
import { smsUsernameBase } from "@/products/messaging/messaging/signins";
import { verifyPassword } from "@/platform/identity/passwords";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, asOwner, makeTenant, makeUser } from "../../../../tests/helpers/fixtures";

/**
 * One platform SMS API signed into by each person (migration 0106, owner's decision 21 Dec 2026): nobody makes API
 * keys; the owner sets each person's SMS password (shown once, Argon2id); every API or SMPP send is recorded as that
 * person, so their allowance and the owner's rules apply (finding S-221).
 */

const meta = { ip: "203.0.113.7", userAgent: "vitest sms sign-ins" };
const SMS = { prove: true, launch: true, run: false, sms: true };
const ok = <T>(r: M.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);

async function asGateway<T = Record<string, unknown>>(sql: string, args: unknown[] = []): Promise<T[]> {
  const c = new Client({ connectionString: process.env.SMSGW_TEST_DATABASE_URL });
  await c.connect();
  try { return (await c.query(sql, args)).rows as T[]; } finally { await c.end(); }
}

let t: string, other: string, owner: Actor, lead: Actor, member: Actor, member2: Actor, otherOwner: Actor, admin: Actor;
async function person(tenant: string, role: Actor["role"]): Promise<Actor> {
  return { userId: await makeUser(tenant, role), tenantId: tenant, role, products: SMS };
}
const item = (over: Record<string, unknown> = {}) => ({ ref: randomBytes(8).toString("hex"), msisdn: "2348031234567", country: "NG", network: "mtn", class: "transactional",
  sender: "SignCo", parts: 1, encoding: "gsm7", expires_at: new Date(Date.now() + 86_400_000).toISOString(), text_enc: "v1.aa.bb.cc", ...over });
const accept = async (cred: string, items: unknown[], door = "http") =>
  (await asGateway<{ r: Record<string, unknown> }>("select messaging.gw_accept($1, $2, $3::jsonb) r", [door, cred, JSON.stringify(items)]))[0].r;
const loginOf = async (userId: string) => (await asOwner<{ id: string; system_id: string }>("select id, system_id from messaging.smpp_logins where user_id = $1", [userId]))[0];

beforeAll(async () => {
  t = await makeTenant(); other = await makeTenant();
  await asOwner("update identity.tenants set products = $2 where id = any($1)", [[t, other], JSON.stringify(SMS)]);
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  owner = await person(t, "owner"); lead = await person(t, "marketing_lead");
  member = await person(t, "marketing_member"); member2 = await person(t, "marketing_member"); otherOwner = await person(other, "owner");
  await db("insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id) values ($1, 100, 'test top-up', 'purchase', null)", [t]);
  await db("insert into messaging.rate_cards(tenant_id, country, network, class, price_ucr) values ($1, 'NG', '*', '*', 2500000)", [t]);
  const { id } = ok(await M.requestSenderId(owner, meta, { sender: "SignCo" }));
  ok(await M.decideSenderId(admin, meta, { senderId: id, approve: true, transactional: true, documents: ["company_registration", "sender_authorisation"] }));
  await db("insert into messaging.transactional_businesses(tenant_id) values ($1) on conflict do nothing", [t]);
});

describe("SMS usernames", () => {
  it("come from the platform username or the email, cut to SMPP's 15 characters", () => {
    expect(smsUsernameBase({ username: "Ada.Obi", email: "x@example.test" })).toBe("ada.obi");
    expect(smsUsernameBase({ username: null, email: "chinedu+sms@example.test" })).toBe("chinedusms");
    expect(smsUsernameBase({ username: null, email: "averyveryverylongname@example.test" })).toBe("averyveryverylo");
    expect(smsUsernameBase({ username: null, email: "_jo@example.test" }).length).toBeGreaterThanOrEqual(4);
    for (const s of ["ab", "a-b", "X"]) expect(smsUsernameBase({ username: s, email: "q@example.test" })).toMatch(/^[a-z0-9][a-z0-9._-]{3,14}$/);
  });
});

describe("the owner sets SMS passwords", () => {
  it("shows the password once, keeps only an Argon2id hash, and audits it", async () => {
    const { username, password } = ok(await M.setSmsPassword(owner, meta, { userId: member.userId }));
    expect(password).toMatch(/^[a-km-zA-HJ-NP-Z2-9]{8}$/);
    const [row] = await asOwner<{ password_hash: string; system_id: string; status: string; set_by: string }>(
      "select password_hash, system_id, status, set_by from messaging.smpp_logins where user_id = $1", [member.userId]);
    expect(row).toMatchObject({ system_id: username, status: "active", set_by: owner.userId });
    expect(await verifyPassword(row.password_hash, password)).toBe(true);
    const [log] = await db<{ n: number }>("select count(*)::int n from platform.audit_log where action = 'sms.signin_created' and target_id = $1 and actor_user_id = $2", [member.userId, owner.userId]);
    expect(log.n).toBe(1);
  });
  it("a reset replaces the password and keeps the username; the old one stops working", async () => {
    const first = ok(await M.setSmsPassword(owner, meta, { userId: member2.userId }));
    const next = ok(await M.setSmsPassword(owner, meta, { userId: member2.userId }));
    expect(next.username).toBe(first.username);
    const [row] = await asOwner<{ password_hash: string }>("select password_hash from messaging.smpp_logins where user_id = $1", [member2.userId]);
    expect(await verifyPassword(row.password_hash, next.password)).toBe(true);
    expect(await verifyPassword(row.password_hash, first.password)).toBe(false);
    expect((await db<{ n: number }>("select count(*)::int n from platform.audit_log where action = 'sms.password_reset' and target_id = $1", [member2.userId]))[0].n).toBe(1);
  });
  it("two people whose names clash get different usernames", async () => {
    const u1 = await makeUser(t, "sales"); const u2 = await makeUser(other, "owner");
    await asOwner("update identity.users set username = 'samename' where id = $1", [u1]);
    await asOwner("update identity.users set email = 'samename@other.example.test' where id = $1", [u2]);
    const a = ok(await M.setSmsPassword(owner, meta, { userId: u1 }));
    const b = ok(await M.setSmsPassword({ userId: u2, tenantId: other, role: "owner", products: SMS }, meta, { userId: u2 }));
    expect(a.username).toBe("samename");
    expect(b.username).toBe("samename2");
  });
  it("nobody but the owner sets them, and never for another business or someone without SMS", async () => {
    for (const who of [lead, member]) await expect(M.setSmsPassword(who, meta, { userId: member.userId })).rejects.toThrow(ForbiddenError);
    expect((await M.setSmsPassword(otherOwner, meta, { userId: member.userId })).ok).toBe(false);
    const noSms = await makeUser(t, "sales");
    await asOwner("update identity.users set services = '{sales}' where id = $1", [noSms]);
    expect((await M.setSmsPassword(owner, meta, { userId: noSms })).ok).toBe(false);
  });
  it("the database refuses everyone else too: no direct writes, no definer call by a lead", async () => {
    const asLead = { tenantId: t, userId: lead.userId, role: "marketing_lead" as const };
    await expect(withTenant(asLead, (q) => q.query("select messaging.set_sms_signin($1, 'mine', '$argon2id$x')", [lead.userId]))).rejects.toThrow(/owner/);
    await expect(withTenant({ ...asLead, userId: owner.userId, role: "owner" as const }, (q) =>
      q.query("insert into messaging.smpp_logins(tenant_id, user_id, system_id, password_hash) values ($1, $2, 'plmine1', '$argon2id$x')", [t, owner.userId]))).rejects.toThrow(/permission denied/);
    await expect(withPlatform(PLATFORM_ACTOR, (q) => q.query("update messaging.smpp_logins set password_hash = '$argon2id$x' where user_id = $1", [member.userId]))).rejects.toThrow(/permission denied/);
    await expect(withTenant({ ...asLead, userId: owner.userId, role: "owner" as const }, (q) =>
      q.query("insert into messaging.api_keys(tenant_id, prefix, secret_hash, label) values ($1, 'abcdefghij', repeat('0', 64), 'k')", [t]))).rejects.toThrow(/permission denied/);
    await expect(withTenant({ ...asLead, userId: owner.userId, role: "owner" as const }, (q) =>
      q.query("select messaging.set_sms_signin($1, 'x1234', 'plain-text')", [member.userId]))).rejects.toThrow(/hash/);
  });
  it("the owner's list shows everyone, and a person sees only their own sign-in", async () => {
    const list = await M.smsSignins(owner);
    expect(list.find((p) => p.userId === member.userId)?.username).toBeTruthy();
    expect(list.find((p) => p.userId === lead.userId)?.username).toBeNull();
    expect((await M.mySmsSignin(member)).username).toBe((await loginOf(member.userId)).system_id);
    expect((await M.mySmsSignin(lead)).username).toBeNull();
    await expect(M.smsSignins(member)).rejects.toThrow(ForbiddenError);
  });
  it("switching a sign-in off stops it at once, and only the owner can", async () => {
    const u = await person(t, "sales");
    ok(await M.setSmsPassword(owner, meta, { userId: u.userId }));
    const { id, system_id } = await loginOf(u.userId);
    await expect(M.setSmsSigninState(member, meta, { userId: u.userId, on: false })).rejects.toThrow(ForbiddenError);
    expect((await M.setSmsSigninState(owner, meta, { userId: u.userId, on: true, addresses: ["0.0.0.0/0"] })).ok).toBe(false);
    ok(await M.setSmsSigninState(owner, meta, { userId: u.userId, on: true, addresses: ["203.0.113.40"] }));
    expect((await asGateway<{ allowed_cidrs: string[] }>("select allowed_cidrs from messaging.gw_login($1)", [system_id]))[0].allowed_cidrs).toEqual(["203.0.113.40/32"]);
    ok(await M.setSmsSigninState(owner, meta, { userId: u.userId, on: false }));
    expect((await asGateway<{ status: string }>("select status from messaging.gw_login($1)", [system_id]))[0].status).toBe("disabled");
    expect(await accept(id, [item()])).toEqual({ ok: false, code: "no_login" });
    expect((await db<{ n: number }>("select count(*)::int n from platform.audit_log where action = 'sms.signin_changed' and target_id = $1", [u.userId]))[0].n).toBe(2);
  });
  it("HTTP from any address is only by the owner's audited choice (S-340)", async () => {
    const u = await person(t, "sales");
    ok(await M.setSmsPassword(owner, meta, { userId: u.userId }));
    const { system_id } = await loginOf(u.userId);
    expect((await asGateway<{ http_any: boolean }>("select http_any from messaging.gw_login($1)", [system_id]))[0].http_any).toBe(false);
    ok(await M.setSmsSigninState(owner, meta, { userId: u.userId, on: true, anyAddress: true }));
    expect((await asGateway<{ http_any: boolean }>("select http_any from messaging.gw_login($1)", [system_id]))[0].http_any).toBe(true);
    const [log] = await db<{ m: Record<string, unknown> }>("select metadata m from platform.audit_log where action = 'sms.signin_changed' and target_id = $1 order by id desc limit 1", [u.userId]);
    expect(log.m).toMatchObject({ any_address_before: false, any_address: true, addresses_before: [] });
  });
  it("the owner's switch and the super admin's lock never undo each other (S-341)", async () => {
    const u = await person(t, "sales");
    ok(await M.setSmsPassword(owner, meta, { userId: u.userId }));
    const { id, system_id } = await loginOf(u.userId);
    const status = async () => (await asGateway<{ status: string }>("select status from messaging.gw_login($1)", [system_id]))[0].status;
    // The super admin locks; the owner resetting the password or switching it on doesn't lift the lock.
    ok(await M.updateSmppLogin(admin, meta, { loginId: id, status: "locked" }));
    ok(await M.setSmsPassword(owner, meta, { userId: u.userId }));
    ok(await M.setSmsSigninState(owner, meta, { userId: u.userId, on: true }));
    expect(await status()).toBe("disabled");
    expect(await accept(id, [item()])).toEqual({ ok: false, code: "no_login" });
    expect((await M.smsSignins(owner)).find((p) => p.userId === u.userId)?.lockedByPlatform).toBe(true);
    // The owner switches off; the super admin's unlock doesn't switch it back on.
    ok(await M.setSmsSigninState(owner, meta, { userId: u.userId, on: false }));
    ok(await M.updateSmppLogin(admin, meta, { loginId: id, status: "active" }));
    expect(await status()).toBe("disabled");
    ok(await M.setSmsSigninState(owner, meta, { userId: u.userId, on: true }));
    expect(await status()).toBe("active");
    // And the console can't change the addresses the owner set.
    expect((await M.updateSmppLogin(admin, meta, { loginId: id, allowedCidrs: [] })).ok).toBe(false);
  });
  it("a sign-in can't point at a person of another business, even written directly (S-343)", async () => {
    await expect(asOwner("insert into messaging.smpp_logins(tenant_id, user_id, system_id, password_hash) values ($1, $2, 'crossbiz01', '$argon2id$x')",
      [t, otherOwner.userId])).rejects.toThrow(/smpp_logins_user_fk/);
  });
  it("the console can't switch an old business login back on", async () => {
    const [old] = await asOwner<{ id: string }>("insert into messaging.smpp_logins(tenant_id, system_id, password_hash, status) values ($1, 'ploldbiz01', '$argon2id$x', 'disabled') returning id", [t]);
    expect((await M.updateSmppLogin(admin, meta, { loginId: old.id, status: "active" })).ok).toBe(false);
    await expect(asOwner("update messaging.smpp_logins set status = 'active' where id = $1", [old.id])).rejects.toThrow(/smpp_logins_person/);
  });
});

describe("sending through a sign-in", () => {
  let ownerLogin: string;
  beforeAll(async () => {
    ok(await M.setSmsPassword(owner, meta, { userId: owner.userId }));
    ownerLogin = (await loginOf(owner.userId)).id;
  });

  it("records the person on every message, over HTTP and SMPP, and the owner needs no allowance", async () => {
    for (const door of ["http", "smpp"]) {
      const r = await accept(ownerLogin, [item()], door);
      expect(r.ok).toBe(true);
      const [m] = await asOwner<{ sent_by: string; login_id: string; api_key_id: string | null; door: string }>(
        "select sent_by, login_id, api_key_id, door from messaging.messages where id = $1", [(r.ids as number[])[0]]);
      expect(m).toEqual({ sent_by: owner.userId, login_id: ownerLogin, api_key_id: null, door });
    }
    const [{ ref }] = await asOwner<{ ref: string }>("select ref from messaging.messages where login_id = $1 and door = 'http' limit 1", [ownerLogin]);
    const [again] = await asGateway<{ r: Record<string, unknown> }>("select messaging.gw_accepted('http', $1, $2) r", [ownerLogin, ref]);
    expect(again.r.ok).toBe(true);
  });

  it("a team member's allowance covers their sends: none refuses, an amount runs out (S-221)", async () => {
    const u = await person(t, "marketing_member");
    ok(await M.setSmsPassword(owner, meta, { userId: u.userId }));
    const login = (await loginOf(u.userId)).id;
    expect(await accept(login, [item()])).toEqual({ ok: false, code: "allowance_used" });
    ok(await M.setAllowance(owner, meta, { userId: u.userId, kind: "total", credits: 3 }));
    expect((await asGateway<{ r: string | null }>("select messaging.gw_may_spend($1, 2500000) r", [login]))[0].r).toBeNull();
    expect((await accept(login, [item()])).ok).toBe(true);
    expect((await asGateway<{ r: string | null }>("select messaging.gw_may_spend($1, 2500000) r", [login]))[0].r).toBe("allowance_used");
    const before = (await asOwner<{ n: number }>("select count(*)::int n from messaging.messages where sent_by = $1", [u.userId]))[0].n;
    expect(await accept(login, [item()])).toEqual({ ok: false, code: "allowance_used" });
    expect((await asOwner<{ n: number }>("select count(*)::int n from messaging.messages where sent_by = $1", [u.userId]))[0].n).toBe(before);
    // The allowance screen counts the API send as spent.
    const mine = await M.myAllowance(u);
    expect(mine.spentUcr).toBe(2_500_000);
    ok(await M.setAllowance(owner, meta, { userId: u.userId, kind: "unlimited" }));
    expect((await accept(login, [item()])).ok).toBe(true);
  });

  it("stops at once when the owner takes SMS away or the person leaves", async () => {
    const u = await person(t, "sales");
    ok(await M.setSmsPassword(owner, meta, { userId: u.userId }));
    ok(await M.setAllowance(owner, meta, { userId: u.userId, kind: "unlimited" }));
    const { id, system_id } = await loginOf(u.userId);
    expect((await accept(id, [item()])).ok).toBe(true);
    await asOwner("update identity.users set services = '{sales}' where id = $1", [u.userId]);
    expect(await accept(id, [item()])).toEqual({ ok: false, code: "not_allowed_by_owner" });
    expect((await asGateway<{ r: string | null }>("select messaging.gw_may_spend($1, 1) r", [id]))[0].r).toBe("not_allowed_by_owner");
    await asOwner("update identity.users set services = null, status = 'disabled' where id = $1", [u.userId]);
    expect(await accept(id, [item()], "smpp")).toEqual({ ok: false, code: "not_allowed_by_owner" });
    expect((await asGateway<{ status: string }>("select status from messaging.gw_login($1)", [system_id]))[0].status).toBe("disabled");
  });

  it("a sign-in reads only the messages it sent through the API", async () => {
    const u = await person(t, "marketing_lead");
    ok(await M.setSmsPassword(owner, meta, { userId: u.userId }));
    ok(await M.setAllowance(owner, meta, { userId: u.userId, kind: "unlimited" }));
    const login = (await loginOf(u.userId)).id;
    const r = await accept(login, [item({ customer_ref: "lead-1" })]);
    const mine = await asGateway<{ customer_ref: string }>("select customer_ref from messaging.gw_messages($1, null, null, null, 100)", [login]);
    expect(mine.map((m) => m.customer_ref)).toEqual(["lead-1"]);
    const ownerRef = (await asOwner<{ ref: string }>("select ref from messaging.messages where sent_by = $1 limit 1", [owner.userId]))[0].ref;
    expect(await asGateway("select * from messaging.gw_message($1, $2)", [login, ownerRef])).toEqual([]);
    const myRef = (await asOwner<{ ref: string }>("select ref from messaging.messages where id = $1", [(r.ids as number[])[0]]))[0].ref;
    expect((await asGateway("select * from messaging.gw_message($1, $2)", [login, myRef])).length).toBe(1);
  });

  it("the gateway role can call the new function but can't write sign-ins", async () => {
    await expect(asGateway("update messaging.smpp_logins set status = 'active'")).rejects.toThrow(/permission denied/);
    await expect(asGateway("select messaging.set_sms_signin($1, 'gw123', '$argon2id$x')", [owner.userId])).rejects.toThrow(/permission denied/);
  });
});
