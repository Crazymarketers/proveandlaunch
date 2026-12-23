import { randomUUID } from "node:crypto";
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as Ctl from "@/platform/identity/controls";
import * as Kyc from "@/platform/identity/kyc";
import * as M from "@/products/messaging/messaging";
import * as C from "@/platform/admin/commands";
import { can, STAFF_ROLE_PERMS, type Actor } from "@/platform/identity/permissions";
import { createSession, getSession } from "@/platform/identity/sessions";
import { ForbiddenError } from "@/platform/identity/errors";
import { hashToken } from "@/shared/security/crypto";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { asOwner, makeTenant, makeUser, PLATFORM_ACTOR } from "../../../tests/helpers/fixtures";
import { codeFor } from "../../../tests/helpers/authenticator";
import { smsSignin } from "../../../tests/helpers/sms-signins";

/*
 * BetaSMS spec, phase 3b (migration 0098): sign-out time, platform staff roles, ID checks (KYC levels) and SMS feature
 * switches per business. Permissions and isolation first, then what each control does.
 */

const meta = { ip: "203.0.113.98", userAgent: "vitest controls" };
const SMS = { prove: false, launch: true, run: false, sms: true };
const ok = <T>(r: { ok: true; data: T } | { ok: false; error: string }): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const asBiz = (a: Actor) => ({ tenantId: a.tenantId!, userId: a.userId, role: a.role as "owner" });
const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0x25, 0x45, 0x4f, 0x46]);

let t: string, other: string;
let owner: Actor, lead: Actor, otherOwner: Actor, admin: Actor, admin2: Actor;

beforeAll(async () => {
  t = await makeTenant("Controls Ltd"); other = await makeTenant("Other Controls Ltd");
  await asOwner("update identity.tenants set products = $2 where id = any($1)", [[t, other], JSON.stringify(SMS)]);
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner", products: SMS };
  lead = { userId: await makeUser(t, "marketing_lead"), tenantId: t, role: "marketing_lead", products: SMS };
  otherOwner = { userId: await makeUser(other, "owner"), tenantId: other, role: "owner", products: SMS };
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  admin2 = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
});
afterAll(async () => {
  await asOwner("update identity.session_settings set idle_minutes = 30, staff_idle_minutes = 30, business_max_minutes = 120");
  await asOwner("update identity.users set staff_role_id = null where staff_role_id is not null");
  await asOwner("delete from identity.kyc_documents where tenant_id = any($1)", [[t, other]]);
  await asOwner("delete from identity.kyc_requests where tenant_id = any($1)", [[t, other]]);
  await asOwner("delete from identity.kyc_status where tenant_id = any($1)", [[t, other]]);
  await asOwner("update identity.kyc_levels set needs = '{}', topup_credits_30d = null, may_resell = true where level > 0");
  await asOwner("update identity.kyc_levels set topup_credits_30d = null, may_resell = true where level = 0");
});

describe("sign-out time", () => {
  it("only the owner sets the business's time, within the platform's longest; the database agrees", async () => {
    await expect(Ctl.setMySignOut(lead, meta, { minutes: 10 })).rejects.toThrow(ForbiddenError);
    await expect(withTenant(asBiz(lead), (q) => q.query("update identity.tenants set idle_minutes = 10 where id = $1", [t]))).rejects.toThrow(/Only an? owner/);
    expect((await Ctl.setMySignOut(owner, meta, { minutes: 500 })).ok).toBe(false);
    await expect(withTenant(asBiz(owner), (q) => q.query("update identity.tenants set idle_minutes = 200 where id = $1", [t]))).rejects.toThrow(/at most 120/);
    // Shorter needs no code; longer does.
    ok(await Ctl.setMySignOut(owner, meta, { minutes: 10 }));
    expect((await Ctl.setMySignOut(owner, meta, { minutes: 60 })).ok).toBe(false);
    ok(await Ctl.setMySignOut(owner, meta, { minutes: 60, code: await codeFor(owner.userId) }));
    expect((await Ctl.mySignOut(owner)).minutes).toBe(60);
  });

  it("a session idle past the business's time is signed out; another business keeps the default", async () => {
    ok(await Ctl.setMySignOut(owner, meta, { minutes: 10 }));
    const sales = await makeUser(t, "sales");
    const s1 = await createSession(sales, { ...meta, mfaPassed: false });
    const otherSales = await makeUser(other, "sales");
    const s2 = await createSession(otherSales, { ...meta, mfaPassed: false });
    await asOwner("update identity.sessions set last_seen_at = now() - interval '15 minutes' where token_hash = any($1)", [[hashToken(s1.token), hashToken(s2.token)]]);
    expect(await getSession(s1.token)).toBeNull();
    expect(await getSession(s2.token)).not.toBeNull();
  });

  it("the platform's figures need a code and the console permission; staff use the staff figure", async () => {
    await expect(Ctl.saveSessionSettings(owner, meta, { idleMinutes: 20, staffIdleMinutes: 15, businessMaxMinutes: 60 })).rejects.toThrow(ForbiddenError);
    expect((await Ctl.saveSessionSettings(admin, meta, { idleMinutes: 20, staffIdleMinutes: 15, businessMaxMinutes: 60 })).ok).toBe(false);
    expect((await Ctl.saveSessionSettings(admin, meta, { idleMinutes: 90, staffIdleMinutes: 15, businessMaxMinutes: 60, code: await codeFor(admin.userId) })).ok).toBe(false);
    ok(await Ctl.saveSessionSettings(admin, meta, { idleMinutes: 20, staffIdleMinutes: 15, businessMaxMinutes: 60, code: await codeFor(admin.userId) }));
    const s = await createSession(admin2.userId, { ...meta, mfaPassed: true });
    await asOwner("update identity.sessions set last_seen_at = now() - interval '16 minutes' where token_hash = $1", [hashToken(s.token)]);
    const row = (await asOwner<{ idle_minutes: number }>("select idle_minutes from identity.session_lookup($1)", [hashToken(s.token)]))[0];
    expect(row.idle_minutes).toBe(15);
  });
});

describe("staff roles", () => {
  it("a role limits a staff member to its permissions; no role is a full admin", () => {
    const limited: Actor = { ...admin2, staffPerms: ["platform.console", "platform.sms.manage"], staffLevel: 1 };
    expect(can(limited, "platform.sms.manage")).toBe(true);
    expect(can(limited, "business.manage_all")).toBe(false);
    expect(can(limited, "platform.staff.manage")).toBe(false);
    expect(can(admin, "platform.staff.manage")).toBe(true);
    // Business people are never affected by a stray list.
    expect(can({ ...owner, staffPerms: [] }, "billing.manage", { tenantId: t })).toBe(true);
  });

  it("the role list in code matches the database check", async () => {
    const bad = withPlatform({ userId: admin.userId }, (q) => q.query("insert into identity.staff_roles(name, perms, created_by) values ('x', array['platform.console','platform.staff.manage'], $1)", [admin.userId]));
    await expect(bad).rejects.toThrow(/check/);
    const all = await withPlatform({ userId: admin.userId }, (q) => q.query("insert into identity.staff_roles(name, perms, created_by) values ('All perms test', $2, $1) returning id", [admin.userId, [...STAFF_ROLE_PERMS]]));
    expect(all.rowCount).toBe(1);
    await withPlatform({ userId: admin.userId }, (q) => q.query("delete from identity.staff_roles where name = 'All perms test'"));
  });

  it("full admins make and give roles with a code, never their own; the session carries the role", async () => {
    const id = ok(await Ctl.saveStaffRole(admin, meta, { name: "Support level 1", perms: ["platform.sms.manage"], level: 1, code: await codeFor(admin.userId) })).id;
    expect((await Ctl.setStaffRole(admin, meta, { userId: admin.userId, roleId: id, code: await codeFor(admin.userId) })).ok).toBe(false);
    // The database refuses it too, whatever the app does.
    await expect(withPlatform({ userId: admin.userId }, (q) => q.query("update identity.users set staff_role_id = $2 where id = $1", [admin.userId, id]))).rejects.toThrow(/own staff role/);
    ok(await Ctl.setStaffRole(admin, meta, { userId: admin2.userId, roleId: id, code: await codeFor(admin.userId) }));
    const s = await createSession(admin2.userId, { ...meta, mfaPassed: true });
    const su = await getSession(s.token);
    expect(su?.staffPerms).toEqual(["platform.console", "platform.sms.manage"]);
    expect(su?.staffLevel).toBe(1);
    // A limited staff member can't manage roles, in the app or the database.
    const limited: Actor = { ...admin2, staffPerms: su!.staffPerms, staffLevel: 1 };
    await expect(Ctl.staffRoles(limited)).rejects.toThrow(ForbiddenError);
    await expect(withPlatform({ userId: admin2.userId }, (q) => q.query("update identity.staff_roles set perms = $2 where id = $1", [id, ["platform.console", "business.manage_all"]]))).rejects.toThrow(/full admin/);
    await expect(withPlatform({ userId: admin2.userId }, (q) => q.query("update identity.users set staff_role_id = null where id = $1", [admin2.userId]))).rejects.toThrow(/full admin/);
    // A role someone holds can't be removed.
    expect((await Ctl.deleteStaffRole(admin, meta, { id, code: await codeFor(admin.userId) })).ok).toBe(false);
  });

  it("the console lists roles and staff; a role is renamed, a clashing name refused, and an unused role removed", async () => {
    const code = async () => codeFor(admin.userId);
    const id = ok(await Ctl.saveStaffRole(admin, meta, { name: "Spare role", perms: [], level: 2, code: await code() })).id;
    expect((await Ctl.saveStaffRole(admin, meta, { name: "spare ROLE", perms: [], level: 1, code: await code() })).ok).toBe(false);
    ok(await Ctl.saveStaffRole(admin, meta, { id, name: "Spare role renamed", perms: ["platform.sms.manage"], level: 1, code: await code() }));
    expect((await Ctl.saveStaffRole(admin, meta, { id: randomUUID(), name: "Gone role", perms: [], level: 1, code: await code() })).ok).toBe(false);
    expect((await Ctl.saveStaffRole(admin, meta, { name: "x", perms: [], level: 1 })).ok).toBe(false);
    const list = await Ctl.staffRoles(admin);
    expect(list.roles.find((r) => r.id === id)).toMatchObject({ name: "Spare role renamed", level: 1, members: 0, perms: ["platform.console", "platform.sms.manage"] });
    expect(list.staff.find((x) => x.userId === admin.userId)?.isMe).toBe(true);
    expect((await Ctl.deleteStaffRole(admin, meta, { id })).ok).toBe(false);
    expect((await Ctl.deleteStaffRole(admin, meta, { id: "not-a-uuid" })).ok).toBe(false);
    ok(await Ctl.deleteStaffRole(admin, meta, { id, code: await code() }));
    expect((await Ctl.deleteStaffRole(admin, meta, { id, code: await code() })).ok).toBe(false);
    expect((await Ctl.setStaffRole(admin, meta, { userId: admin2.userId, roleId: randomUUID(), code: await code() })).ok).toBe(false);
    expect((await Ctl.setStaffRole(admin, meta, { userId: randomUUID(), roleId: null, code: await code() })).ok).toBe(false);
  });

  it("only a full admin makes staff accounts, in the app and the database (S-273)", async () => {
    const limited: Actor = { ...admin2, staffPerms: ["platform.console", "business.manage_all"], staffLevel: 2 };
    await expect(C.createStaffLogin(limited, meta, { name: "Sneaky", email: "sneaky@example.test", reason: "test" })).rejects.toThrow(ForbiddenError);
    await expect(withPlatform({ userId: admin2.userId }, (q) => q.query("insert into identity.users(tenant_id, email, name, role, password_hash, status) values (null, 'x2@example.test', 'x', 'super_admin', 'x', 'active')"))).rejects.toThrow(/full admin/);
    // Security alert actions need platform.security, which a console-only role lacks (S-277).
    expect(can({ ...admin2, staffPerms: ["platform.console"], staffLevel: 1 }, "platform.security")).toBe(false);
  });

  it("a level 1 role can't be the second person on a console credit", async () => {
    const limited: Actor = { ...admin2, staffPerms: ["platform.console", "business.manage_all"], staffLevel: 1 };
    const r = await C.decideCreditRequest(limited, meta, { id: randomUUID(), decision: "approve", code: "123456" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/level 2/);
  });
});

describe("ID checks (KYC levels)", () => {
  it("only the owner sends papers, only for their own business; staff decide", async () => {
    ok(await Kyc.saveKycLevel(admin, meta, { level: 1, name: "Verified business", needs: ["company_registration"], topupCredits30d: null, mayResell: true, code: await codeFor(admin.userId) }));
    await asOwner("delete from identity.kyc_status where tenant_id = any($1)", [[t, other]]);
    await asOwner("update identity.kyc_requests set status = 'withdrawn', decided_at = now() where tenant_id = any($1) and status = 'pending'", [[t, other]]);
    await expect(Kyc.askKycLevel(lead, meta, { level: 1 })).rejects.toThrow(ForbiddenError);
    await expect(Kyc.saveKycLevel(owner, meta, { level: 1, name: "x", needs: [], topupCredits30d: null, mayResell: true })).rejects.toThrow(ForbiddenError);
    const id = ok(await Kyc.askKycLevel(owner, meta, { level: 1, note: "Here you go" })).id;
    expect((await Kyc.askKycLevel(owner, meta, { level: 1 })).ok).toBe(false);
    // Another business can't see the request or add papers to it.
    expect((await withTenant(asBiz(otherOwner), (q) => q.query("select 1 from identity.kyc_requests where id = $1", [id]))).rowCount).toBe(0);
    await expect(withTenant(asBiz(otherOwner), (q) => q.query(`insert into identity.kyc_documents(tenant_id, request_id, kind, file_name, mime, bytes, ciphertext)
      values ($1,$2,'id_card','a.pdf','application/pdf',1,'\\x00')`, [other, id]))).rejects.toThrow(/row-level security/);
    // A business can't approve itself.
    await expect(withTenant(asBiz(owner), (q) => q.query("update identity.kyc_requests set status = 'approved', decided_at = now() where id = $1", [id]))).rejects.toThrow(/row-level security/);
    await expect(withTenant(asBiz(owner), (q) => q.query("insert into identity.kyc_status(tenant_id, level, decided_by) values ($1, 1, $2)", [t, owner.userId]))).rejects.toThrow(/row-level security|permission/);
  });

  it("checks each file by its bytes, stores it encrypted, and approves only with every paper", async () => {
    const req = (await Kyc.myKyc(owner)).requests.find((r) => r.status === "pending")!;
    expect((await Kyc.addKycPaper(owner, meta, { requestId: req.id, kind: "company_registration", fileName: "cert.pdf", bytes: new TextEncoder().encode("<html>not a pdf") })).ok).toBe(false);
    expect((await Kyc.decideKyc(admin, meta, { requestId: req.id, approve: true, note: "", code: await codeFor(admin.userId) })).ok).toBe(false);
    ok(await Kyc.addKycPaper(owner, meta, { requestId: req.id, kind: "company_registration", fileName: "../../etc/cert.pdf", bytes: PDF }));
    const stored = (await asOwner<{ ciphertext: Buffer; file_name: string; mime: string }>("select ciphertext, file_name, mime from identity.kyc_documents where request_id = $1", [req.id]))[0];
    expect(stored.file_name).toBe("cert.pdf");
    expect(stored.mime).toBe("application/pdf");
    expect(Buffer.from(stored.ciphertext).includes(Buffer.from("%PDF"))).toBe(false);
    const paperId = (await Kyc.myKyc(owner)).requests[0].papers[0].id;
    const opened = await Kyc.openKycPaper(admin, meta, paperId);
    expect(Buffer.compare(opened!.bytes, Buffer.from(PDF))).toBe(0);
    ok(await Kyc.decideKyc(admin, meta, { requestId: req.id, approve: true, note: "", code: await codeFor(admin.userId) }));
    expect((await Kyc.myKyc(owner)).current.level).toBe(1);
    const logged = await asOwner<{ n: number }>("select count(*)::int n from platform.audit_log where action = 'kyc.paper_opened' and target_id = $1", [req.id]);
    expect(logged[0].n).toBe(1);
  });

  it("the owner withdraws a waiting request once; the console shows waiting requests with what's missing", async () => {
    await asOwner("update identity.kyc_requests set status = 'withdrawn', decided_at = now() where tenant_id = $1 and status = 'pending'", [other]);
    await asOwner("update identity.kyc_levels set needs = '{id_card}' where level = 1");
    const id = ok(await Kyc.askKycLevel(otherOwner, meta, { level: 1 })).id;
    await expect(Kyc.kycConsole(otherOwner)).rejects.toThrow(ForbiddenError);
    const c = await Kyc.kycConsole(admin);
    expect(c.levels.length).toBeGreaterThan(0);
    expect(c.waiting.find((r) => r.id === id)).toMatchObject({ business: "Other Controls Ltd", missing: ["id_card"] });
    expect((await Kyc.withdrawKyc(otherOwner, meta, { requestId: "x" })).ok).toBe(false);
    ok(await Kyc.withdrawKyc(otherOwner, meta, { requestId: id }));
    expect((await Kyc.withdrawKyc(otherOwner, meta, { requestId: id })).ok).toBe(false);
    expect((await Kyc.kycConsole(admin)).decided.find((r) => r.id === id)?.status).toBe("withdrawn");
    await asOwner("update identity.kyc_levels set needs = '{}' where level = 1");
  });

  it("a business can only withdraw its request: no note, no decider, no date it picks (S-280); a level 1 role can't approve (S-279)", async () => {
    await asOwner("update identity.kyc_requests set status = 'withdrawn', decided_at = now() where tenant_id = $1 and status = 'pending'", [other]);
    const id = ok(await Kyc.askKycLevel(otherOwner, meta, { level: 1 })).id;
    const limited: Actor = { ...admin2, staffPerms: ["platform.console", "business.manage_all"], staffLevel: 1 };
    expect((await Kyc.decideKyc(limited, meta, { requestId: id, approve: true, note: "", code: "123456" })).ok).toBe(false);
    await withTenant(asBiz(otherOwner), (q) => q.query("update identity.kyc_requests set status = 'withdrawn', decided_at = now() + interval '10 years', decision_note = 'approved by me' where id = $1", [id]));
    const r = (await asOwner<{ late: boolean; note: string | null }>("select decided_at > now() + interval '1 minute' late, decision_note note from identity.kyc_requests where id = $1", [id]))[0];
    expect(r).toEqual({ late: false, note: null });
  });

  it("the level's 30-day limit stops a top-up that would pass it; papers of refused requests go after 30 days", async () => {
    ok(await Kyc.saveKycLevel(admin, meta, { level: 0, name: "Not checked yet", needs: [], topupCredits30d: 100, mayResell: false, code: await codeFor(admin.userId) }));
    expect(await withTenant(asBiz(otherOwner), (q) => Kyc.kycLimit(q, other))).toBe(100);
    expect(await withTenant(asBiz(otherOwner), (q) => Kyc.kycMayResell(q, other))).toBe(false);
    const saved = await C.saveReseller(admin, meta, { tenantId: other, name: "Other", level: "reseller", maxCustomers: 5, maxOwedCredits: 0, active: true });
    expect(saved.ok).toBe(false);
    // Refused, decided 31 days ago: the papers go, the request stays as a record.
    await asOwner("update identity.kyc_levels set needs = '{}' where level = 1");
    const id = ok(await Kyc.askKycLevel(otherOwner, meta, { level: 1 })).id;
    ok(await Kyc.addKycPaper(otherOwner, meta, { requestId: id, kind: "id_card", fileName: "id.pdf", bytes: PDF }));
    ok(await Kyc.decideKyc(admin, meta, { requestId: id, approve: false, note: "Blurry" }));
    await asOwner("update identity.kyc_requests set decided_at = now() - interval '31 days' where id = $1", [id]);
    expect(await Kyc.purgeKycPapers()).toBeGreaterThanOrEqual(1);
    expect((await asOwner("select 1 from identity.kyc_documents where request_id = $1", [id])).length).toBe(0);
    expect((await asOwner("select 1 from identity.kyc_requests where id = $1", [id])).length).toBe(1);
  });
});

describe("SMS feature switches", () => {
  it("only the SMS console sets them; a business reads only its own", async () => {
    await expect(M.setBusinessFeatures(owner, meta, { tenantId: t, off: [], note: "" })).rejects.toThrow(ForbiddenError);
    await expect(withTenant(asBiz(owner), (q) => q.query("insert into messaging.business_features(tenant_id, off, updated_by) values ($1, '{}', $2)", [t, owner.userId]))).rejects.toThrow(/row-level security/);
    expect((await M.setBusinessFeatures(admin, meta, { tenantId: t, off: ["api"], note: "" })).ok).toBe(false);
    ok(await M.setBusinessFeatures(admin, meta, { tenantId: t, off: ["api", "address_book", "webhooks", "top_up"], note: "Misused the API" }));
    expect(await M.myFeaturesOff(owner)).toEqual(["api", "address_book", "webhooks", "top_up"]);
    expect(await M.myFeaturesOff(otherOwner)).toEqual([]);
  });

  it("each switched-off feature is refused where it starts", async () => {
    expect((await M.createContactGroup(owner, meta, { name: "g", consentSource: "signed up at our shop" })).ok).toBe(false);
    expect((await M.setWebhook(owner, meta, { url: "https://example.com/hook" })).ok).toBe(false);
    ok(await M.setWebhook(owner, meta, { url: null }));
    const top = await M.startSmsTopup(owner, meta, { gateway: "paystack", amount: 10000 });
    expect(top.ok).toBe(false);
    // The other business is untouched.
    expect((await M.createContactGroup(otherOwner, meta, { name: "g", consentSource: "signed up at our shop" })).ok).toBe(true);
  });

  it("a business can't read the staff's note on its switches (S-280)", async () => {
    ok(await M.setBusinessFeatures(admin, meta, { tenantId: other, off: ["exports"], note: "internal reason" }));
    expect((await withTenant(asBiz(otherOwner), (q) => q.query("select note from messaging.business_features"))).rowCount).toBe(0);
    expect(await M.myFeaturesOff(otherOwner)).toEqual(["exports"]);
    ok(await M.setBusinessFeatures(admin, meta, { tenantId: other, off: [], note: "" }));
  });

  it("the gateway refuses the HTTP API at once when it is switched off", async () => {
    await asOwner("delete from messaging.business_features where tenant_id = $1", [t]);
    const login = await smsSignin(t, { userId: owner.userId });
    const [{ system_id }] = await asOwner<{ system_id: string }>("select system_id from messaging.smpp_logins where id = $1", [login]);
    ok(await M.setBusinessFeatures(admin, meta, { tenantId: t, off: ["api"], note: "Paused" }));
    expect((await asOwner<{ api_on: boolean }>("select api_on from messaging.gw_login($1)", [system_id]))[0].api_on).toBe(false);
    const r = (await asOwner<{ r: { ok: boolean; code: string } }>("select messaging.gw_accept('http', $1, '[]'::jsonb) r", [login]))[0].r;
    expect(r).toEqual({ ok: false, code: "not_allowed" });
    ok(await M.setBusinessFeatures(admin, meta, { tenantId: t, off: [], note: "" }));
    expect((await asOwner<{ api_on: boolean }>("select api_on from messaging.gw_login($1)", [system_id]))[0].api_on).toBe(true);
  });
});

void PLATFORM_ACTOR;
