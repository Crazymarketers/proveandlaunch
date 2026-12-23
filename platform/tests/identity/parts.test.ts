import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as B from "@/platform/business/commands";
import * as M from "@/products/messaging/messaging";
import * as C from "@/platform/admin/commands";
import { member } from "@/platform/business/overview";
import { businessParts, keepHiddenOff, partsOffFor, partsToPassOn, releases, setBusinessParts, setRelease, tenantsWithoutPart } from "@/platform/identity";
import { ForbiddenError } from "@/platform/identity/errors";
import { PERMISSIONS, can, partsForRole, type Actor } from "@/platform/identity/permissions";
import { PARTS, PART_KEYS, PERMISSION_PARTS, partInfo, partLinkAllowed, partList, partOn, partParent, partPath, partPathAllowed, partRefusal, tidyPartsOff, type PartKey } from "@/platform/identity/parts";
import { createSession, getSession } from "@/platform/identity/sessions";
import { authorize } from "@/shared/security/guard";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { asOwner, makeTenant, makeUser, PLATFORM_ACTOR } from "../../../tests/helpers/fixtures";
import { codeFor } from "../../../tests/helpers/authenticator";

/**
 * Part switches (migration 0125): super admin, reseller, company, person, and the release switch over all of them.
 * Isolation and permissions first (who may write each level, what the database refuses by itself), then the rule that
 * matters: a level can only take away from the one above it, on the page, in the action and at the gateway.
 */

const meta = { ip: "203.0.113.125", userAgent: "vitest parts" };
const ALL = { prove: true, launch: true, run: true, sms: true };
const ok = (r: { ok: boolean; error?: string }) => { if (!r.ok) throw new Error(r.error); };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const asBiz = (a: Actor) => ({ tenantId: a.tenantId!, userId: a.userId, role: a.role as "owner" });
const lastAudit = async (tenant: string | null, action: string) => (await db("select * from platform.audit_log where tenant_id is not distinct from $1 and action = $2 order by id desc limit 1", [tenant, action]))[0];
/** The person as the next request would see them. */
async function now(a: Actor): Promise<Actor> {
  const { token } = await createSession(a.userId, { ...meta, mfaPassed: true });
  const s = (await getSession(token))!;
  return { ...a, services: s.services, partsOff: s.partsOff, partsSoon: s.partsSoon };
}
const off = (t: string) => withPlatform(PLATFORM_ACTOR, (q) => partsOffFor(q, t));
const featureOn = async (t: string, f: string) => (await asOwner<{ on: boolean }>("select messaging.feature_on($1, $2) as on", [t, f]))[0].on;

let admin: Actor;
let res: { t: string; owner: Actor; lead: Actor }, cust: { t: string; owner: Actor }, cust2: { t: string; owner: Actor }, solo: { t: string; owner: Actor };
let rep: Actor;

const person = async (t: string, role: Actor["role"]): Promise<Actor> => ({ userId: await makeUser(t, role), tenantId: t, role, products: ALL, partsOff: [] });
async function business(name: string) {
  const t = await makeTenant(`${name} ${randomUUID().slice(0, 4)}`);
  await db("update identity.tenants set products = $2 where id = $1", [t, JSON.stringify(ALL)]);
  return { t, owner: await person(t, "owner") };
}
const under = (t: string, of: string) => asOwner("insert into billing.reseller_customers(tenant_id, reseller_tenant_id, joined_by, display_name) values ($1, $2, 'platform', 'Customer')", [t, of]);
const adminOff = async (t: string, keys: PartKey[], note = "Testing the switches") => ok(await setBusinessParts(admin, meta, { tenantId: t, off: keys, note }));

beforeAll(async () => {
  admin = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  const r = await business("Parts Reseller");
  ok(await C.saveReseller(admin, meta, { tenantId: r.t, name: "Parts Reseller", level: "reseller", maxCustomers: 50, maxOwedCredits: 0, active: true, code: await codeFor(admin.userId) }));
  res = { ...r, lead: await person(r.t, "marketing_lead") };
  cust = await business("Parts Customer"); await under(cust.t, res.t);
  cust2 = await business("Parts Second"); await under(cust2.t, res.t);
  solo = await business("Parts Solo");
  rep = await person(cust.t, "sales");
});
// Releases are for everyone, so other test files on this database must find them as the migration left them.
afterAll(async () => { await asOwner("delete from identity.part_releases where key in ('launch.sales.inbox', 'messaging.voice')"); await asOwner("update identity.part_releases set state = 'soon'"); });

describe("the catalogue (no database)", () => {
  it("says which part every permission belongs to", () => {
    for (const p of PERMISSIONS) expect(PERMISSION_PARTS).toHaveProperty(p);
  });
  it("gives every part a parent, a label and a stored form the database accepts", () => {
    for (const k of PART_KEYS) {
      const up = partParent(k);
      if (up) expect(PARTS, k).toHaveProperty([up]);
      expect(partInfo(k).label.length, k).toBeGreaterThan(1);
      expect(partInfo(k).blurb, k).toMatch(/\.$/);
      expect(k).toMatch(/^[a-z]+([.][a-z_]+)*$/);
    }
    expect(partPath("launch.sales.inbox")).toBe("Launch · Sales · Inbox");
  });
  it("switches off everything under a part, and nothing beside it", () => {
    expect(partOn(["launch.sales"], "launch.sales.inbox")).toBe(false);
    expect(partOn(["launch.sales"], "launch.marketing")).toBe(true);
    expect(partOn(["launch.sales.inbox"], "launch.sales")).toBe(true);
    expect(partOn(["run.agent"], "run")).toBe(true);
    expect(partOn(null, "voice")).toBe(true);
  });
  it("keeps billing, settings, team, support and the wallet open with everything off", () => {
    const none = [...PART_KEYS];
    for (const p of ["/app", "/app/billing", "/app/settings", "/app/team", "/app/activity", "/app/account", "/sms/wallet", "/sms/support", "/sms/account", "/sms/customers", "/marketing/account"]) expect(partPathAllowed(none, p), p).toBe(true);
    for (const p of ["/sales", "/sales/inbox", "/marketing/experiments/1", "/app/today", "/sms/send", "/sms/voice", "/api/calls/1", "/api/research/1"]) expect(partPathAllowed(none, p), p).toBe(false);
    const owner: Actor = { userId: "o", tenantId: "t", role: "owner", products: ALL, partsOff: none };
    for (const p of ["billing.manage", "business.settings", "team.manage", "audit.read_own", "business.read_own"] as const) expect(can(owner, p, { tenantId: "t" }), p).toBe(true);
    for (const p of ["sales.workspace", "research.workspace", "run.workspace", "calls.make"] as const) expect(can(owner, p, { tenantId: "t" }), p).toBe(false);
  });
  it("never leaves research approvals stuck when only Marketing is off", () => {
    expect(partPathAllowed(["launch"], "/marketing/approvals")).toBe(true);
    expect(can({ userId: "l", tenantId: "t", role: "marketing_lead", products: ALL, partsOff: ["launch"] }, "marketing.approve", { tenantId: "t" })).toBe(true);
    expect(partLinkAllowed(["launch.marketing"], "/marketing")).toBe(false);
    expect(partLinkAllowed(["prove.ad"], "/marketing/research/new?model=ad")).toBe(false);
    expect(partLinkAllowed(["prove.ad"], "/marketing/research/new?model=idea")).toBe(true);
  });
  it("stores the shortest list, and keeps what a level wasn't shown", () => {
    expect(tidyPartsOff(["launch.sales.inbox", "launch", "nonsense", "run"])).toEqual(["launch", "run"]);
    expect(partList([])).toBe("Nothing off");
    // Off above (messaging): this level isn't shown it, and its own earlier choice survives.
    expect(keepHiddenOff(["messaging.voice"], ["launch", "launch.sales"], ["launch.sales"])).toEqual(["launch.sales", "messaging.voice"]);
    expect(keepHiddenOff([], ["launch"], ["messaging"])).toEqual([]);
    expect(partsToPassOn(["messaging", "voice"], ALL).some((k) => k.startsWith("messaging") || k.startsWith("voice"))).toBe(false);
    // A reseller without Prove has no Prove to pass on.
    expect(partsToPassOn([], { ...ALL, prove: false }).some((k) => k.startsWith("prove"))).toBe(false);
  });
  it("offers an owner only the parts a person's role can use", () => {
    expect(partsForRole("sales", ALL, [])).toContain("launch.sales.inbox");
    expect(partsForRole("sales", ALL, []).some((k) => k.startsWith("prove"))).toBe(false);
    expect(partsForRole("sales", ALL, ["launch.sales"])).not.toContain("launch.sales.inbox");
    expect(partsForRole("research", ALL, [])).toContain("prove.compare");
    expect(partsForRole("sales", { ...ALL, launch: false }, []).some((k) => k.startsWith("launch"))).toBe(false);
  });
  it("tells people who can change it, without blaming them", () => {
    expect(partRefusal({ role: "sales", partsOff: ["launch.sales.inbox"] }, "launch.sales.inbox")).toMatch(/Ask your owner/);
    expect(partRefusal({ role: "owner", partsOff: ["launch"] }, "launch.sales.inbox")).toMatch(/Contact support/);
    expect(partRefusal({ role: "owner", partsOff: [] }, "launch.sales.inbox")).toBeNull();
  });
});

describe("who may change each level", () => {
  it("lets only the super admin release parts or switch a business", async () => {
    for (const a of [res.owner, solo.owner, rep]) {
      expect(() => releases(a)).toThrow(ForbiddenError);
      expect(() => businessParts(a)).toThrow(ForbiddenError);
      await expect(setRelease(a, meta, { key: "voice", state: "off" })).rejects.toBeInstanceOf(ForbiddenError);
      await expect(setBusinessParts(a, meta, { tenantId: a.tenantId, off: [], note: "" })).rejects.toBeInstanceOf(ForbiddenError);
    }
  });
  it("lets only an active reseller's owner switch its own customers", async () => {
    await expect(M.setCustomerParts(res.lead, meta, { customerTenantId: null, off: ["messaging.voice"] })).rejects.toBeInstanceOf(ForbiddenError);
    expect(await M.setCustomerParts(solo.owner, meta, { customerTenantId: null, off: ["messaging.voice"] })).toMatchObject({ ok: false });
    expect(await M.setCustomerParts(res.owner, meta, { customerTenantId: solo.t, off: ["messaging.voice"] })).toMatchObject({ ok: false });
    expect(await M.setCustomerParts(res.owner, meta, { customerTenantId: null, off: ["not.a.part"] })).toMatchObject({ ok: false });
  });
  it("refuses the same in the database, without the app's checks", async () => {
    const write = (a: Actor, c: string | null) => withTenant(asBiz(a), (q) => q.query("insert into identity.customer_parts(tenant_id, customer_tenant_id, off, updated_by) values ($1, $2, '{launch}', $3)", [a.tenantId, c, a.userId]));
    await expect(write(res.owner, solo.t)).rejects.toThrow(/row-level security/);
    await expect(write(res.lead, cust.t)).rejects.toThrow(/row-level security/);
    await expect(withTenant(asBiz(res.owner), (q) => q.query("insert into identity.customer_parts(tenant_id, off, updated_by) values ($1, '{launch}', $2)", [solo.t, res.owner.userId]))).rejects.toThrow(/row-level security/);
    await expect(withTenant(asBiz(cust.owner), (q) => q.query("insert into identity.business_parts(tenant_id, updated_by) values ($1, $2)", [cust.t, cust.owner.userId]))).rejects.toThrow(/row-level security/);
    await expect(withTenant(asBiz(cust.owner), (q) => partsOffFor(q, solo.t))).rejects.toThrow(/not your business/);
    await expect(withTenant(asBiz(cust.owner), (q) => tenantsWithoutPart(q, "run"))).rejects.toThrow(/platform only/);
    for (const f of ["parts_off_for", "parts_off_named"]) await expect(withTenant(asBiz(cust.owner), (q) => q.query(`select identity.${f}($1)`, [solo.t]))).rejects.toThrow(/permission denied/);
    // A reseller may ask what its own customer ends up with.
    expect(await withTenant(asBiz(res.owner), (q) => partsOffFor(q, cust.t))).toContain("voice");
  });
  it("lets an owner switch a person's parts, never their own or another owner's, and nobody else", async () => {
    const set = (a: Actor, id: string) => withTenant(asBiz(a), (q) => q.query("update identity.users set parts_off = '{launch.sales.inbox}' where id = $1", [id]));
    const rep2 = await person(cust.t, "sales");
    await expect(set(rep, rep.userId)).rejects.toThrow();
    await expect(set(cust.owner, cust.owner.userId)).rejects.toThrow(/Owners always/);
    expect((await set(solo.owner, rep2.userId)).rowCount).toBe(0);
    expect((await set(cust.owner, rep2.userId)).rowCount).toBe(1);
  });
});

describe("the switches pass down", () => {
  it("a company without a reseller takes its switches straight from the super admin", async () => {
    await adminOff(solo.t, ["launch.sales.inbox"]);
    const o = await now(solo.owner);
    expect(partOn(o.partsOff, "launch.sales.inbox")).toBe(false);
    expect(partOn(o.partsOff, "launch.sales.meetings")).toBe(true);
    expect(partOn((await now(cust.owner)).partsOff, "launch.sales.inbox")).toBe(true);
    expect(await setBusinessParts(admin, meta, { tenantId: solo.t, off: ["launch"], note: "" })).toMatchObject({ ok: false, field: "note" });
    expect(await lastAudit(solo.t, "parts.business_changed")).toMatchObject({ metadata: expect.objectContaining({ after: "Launch · Sales · Inbox" }) });
    // The staff's note stays with staff.
    expect(JSON.stringify(await lastAudit(solo.t, "parts.business_changed"))).not.toContain("Testing the switches");
    await adminOff(solo.t, []);
    expect(partOn((await now(solo.owner)).partsOff, "launch.sales.inbox")).toBe(true);
  });

  it("what the super admin takes from a reseller, its customers and their people lose too", async () => {
    await adminOff(res.t, ["launch.sales.autopilot"]);
    for (const a of [res.owner, cust.owner, cust2.owner, rep]) expect(partOn((await now(a)).partsOff, "launch.sales.autopilot")).toBe(false);
    expect(partOn((await now(solo.owner)).partsOff, "launch.sales.autopilot")).toBe(true);
    const skip = await withPlatform(PLATFORM_ACTOR, (q) => tenantsWithoutPart(q, "launch.sales.autopilot"));
    expect([res.t, cust.t, cust2.t].every((t) => skip.has(t))).toBe(true);
    expect(skip.has(solo.t)).toBe(false);
    await adminOff(res.t, []);
  });

  it("a reseller switches all its customers or one, never itself, and can't give what it doesn't have", async () => {
    ok(await M.setCustomerParts(res.owner, meta, { customerTenantId: null, off: ["messaging.voice"] }));
    ok(await M.setCustomerParts(res.owner, meta, { customerTenantId: cust.t, off: ["launch.sales.lists"] }));
    expect(partOn(await off(res.t), "messaging.voice")).toBe(true);
    expect(partOn(await off(cust.t), "messaging.voice")).toBe(false);
    expect(partOn(await off(cust.t), "launch.sales.lists")).toBe(false);
    expect(partOn(await off(cust2.t), "messaging.voice")).toBe(false);
    expect(partOn(await off(cust2.t), "launch.sales.lists")).toBe(true);
    expect(await lastAudit(res.t, "reseller.customer_parts_changed")).toBeTruthy();
    // Taken away above: switching it "on" below changes nothing, and the reseller's own choice is still there afterwards.
    await adminOff(res.t, ["messaging"]);
    ok(await M.setCustomerParts(await now(res.owner), meta, { customerTenantId: null, off: [] }));
    expect(partOn(await off(cust2.t), "messaging.voice")).toBe(false);
    await adminOff(res.t, []);
    expect(partOn(await off(cust2.t), "messaging")).toBe(true);
    expect(partOn(await off(cust2.t), "messaging.voice")).toBe(false);
    // A customer can't read what its reseller chose.
    expect((await withTenant(asBiz(cust.owner), (q) => q.query("select 1 from identity.customer_parts"))).rowCount).toBe(0);
  });

  it("a suspended reseller's switches stop applying", async () => {
    await asOwner("update billing.resellers set active = false where tenant_id = $1", [res.t]);
    expect(partOn(await off(cust.t), "messaging.voice")).toBe(true);
    await asOwner("update billing.resellers set active = true where tenant_id = $1", [res.t]);
    expect(partOn(await off(cust.t), "messaging.voice")).toBe(false);
    // What the super admin took from the reseller stays off below it, or suspending one would hand it back (S-423).
    await adminOff(res.t, ["messaging.email"]);
    for (const [no, yes] of [["update billing.resellers set active = false where tenant_id = $1", "update billing.resellers set active = true where tenant_id = $1"],
      ["update identity.tenants set status = 'suspended' where id = $1", "update identity.tenants set status = 'active' where id = $1"]]) {
      await asOwner(no, [res.t]);
      expect(partOn(await off(cust.t), "messaging.email")).toBe(false);
      expect(await featureOn(cust.t, "email")).toBe(false);
      await asOwner(yes, [res.t]);
    }
    await adminOff(res.t, []);
    for (const c of [null, cust.t]) ok(await M.setCustomerParts(res.owner, meta, { customerTenantId: c, off: [] }));
  });

  it("an owner switches a person's parts with their services, and a new role starts clean", async () => {
    const u = await person(cust.t, "sales");
    ok(await B.setServices(await now(cust.owner), meta, { id: u.userId, services: ["sales", "voice", "sms"], partsOff: ["launch.sales.inbox", "prove.compare"] }));
    // prove.compare isn't something a salesperson can use, so it isn't kept.
    expect((await withTenant(asBiz(cust.owner), (q) => member(q, cust.t, u.userId)))!.partsOff).toEqual(["launch.sales.inbox"]);
    expect(partOn((await now(u)).partsOff, "launch.sales.inbox")).toBe(false);
    expect(partOn((await now(cust.owner)).partsOff, "launch.sales.inbox")).toBe(true);
    expect(await lastAudit(cust.t, "team.parts_changed")).toBeTruthy();
    ok(await B.changeRole(await now(cust.owner), meta, { id: u.userId, role: "marketing_member" }));
    expect((await withTenant(asBiz(cust.owner), (q) => member(q, cust.t, u.userId)))!.partsOff).toEqual([]);
    // Something opened again, so the log says so (S-429).
    expect(await lastAudit(cust.t, "team.parts_changed")).toMatchObject({ target_id: u.userId, metadata: expect.objectContaining({ before: "Launch · Sales · Inbox" }) });
  });
});

describe("off means refused on the server", () => {
  it("refuses the page, the permission and the action, says why in the log, and raises no security alert", async () => {
    await adminOff(cust.t, ["launch.sales.inbox"]);
    const { token } = await createSession(rep.userId, { ...meta, mfaPassed: true });
    const alerts = async () => (await db<{ n: number }>("select coalesce(sum(count), 0)::int n from (select count(*) from admin.security_alerts) x"))[0].n;
    const before = await alerts();
    await expect(authorize(token, "business.read_own", { ...meta, path: "/sales/inbox" })).rejects.toBeInstanceOf(ForbiddenError);
    expect(await lastAudit(cust.t, "security.permission_denied")).toMatchObject({ metadata: expect.objectContaining({ reason: "part_off", path: "/sales/inbox" }) });
    expect(await alerts()).toBe(before);
    const a = await authorize(token, "sales.workspace", { ...meta, path: "/sales/pipeline" });
    expect(partRefusal(a, "launch.sales.inbox")).toBeTruthy();
    await adminOff(cust.t, ["launch.sales"]);
    await expect(authorize(token, "sales.workspace", { ...meta, path: "/sales/pipeline" })).rejects.toBeInstanceOf(ForbiddenError);
    // The same when the permission itself is what the part refuses (an action, with no page of the section in its path).
    await expect(authorize(token, "sales.workspace", meta)).rejects.toBeInstanceOf(ForbiddenError);
    expect(await lastAudit(cust.t, "security.permission_denied")).toMatchObject({ metadata: expect.objectContaining({ reason: "part_off" }) });
    expect(await alerts()).toBe(before);
    await adminOff(cust.t, []);
    expect(await authorize(token, "business.read_own", { ...meta, path: "/sales/inbox" })).toMatchObject({ userId: rep.userId });
  });

  it("stops the messaging gateway, and one person's own API sign-in", async () => {
    expect(await featureOn(cust.t, "api")).toBe(true);
    await adminOff(cust.t, ["messaging.developers"]);
    expect([await featureOn(cust.t, "api"), await featureOn(cust.t, "smpp"), await featureOn(cust.t, "web")]).toEqual([false, false, true]);
    await adminOff(cust.t, ["messaging"]);
    for (const f of ["web", "api", "voice", "email", "ussd", "bills", "repeats"]) expect(await featureOn(cust.t, f), f).toBe(false);
    // Paying stays possible.
    expect(await featureOn(cust.t, "top_up")).toBe(true);
    expect((await withTenant(asBiz(cust.owner), (q) => q.query<{ f: string[] }>("select messaging.my_features_off() f"))).rows[0].f).toEqual(expect.arrayContaining(["web", "api", "voice"]));
    await adminOff(cust.t, []);
    const role = async () => (await asOwner<{ r: string | null }>("select identity.sms_sender_role($1, $2) r", [cust.t, rep.userId]))[0]?.r ?? null;
    expect(await role()).toBe("sales");
    await db("update identity.users set parts_off = '{messaging.developers}' where id = $1", [rep.userId]);
    expect(await role()).toBeNull();
    await db("update identity.users set parts_off = null where id = $1", [rep.userId]);
  });
});

describe("releases", () => {
  it("start with every unbuilt part on Soon and every built part on", async () => {
    const rows = await db<{ key: string; state: string }>("select key, state from identity.part_releases order by key");
    expect(rows.map((r) => r.key).sort()).toEqual(PART_KEYS.filter((k) => !partInfo(k).built).sort());
    expect(rows.every((r) => r.state === "soon")).toBe(true);
    for (const r of await releases(admin)) expect(r.state, r.key).toBe(partInfo(r.key).built ? "on" : "soon");
  });
  it("won't release what isn't built, and needs a reason to take something back", async () => {
    expect(await setRelease(admin, meta, { key: "voice.desk", state: "on" })).toMatchObject({ ok: false, error: expect.stringContaining("isn’t built yet") });
    expect(await setRelease(admin, meta, { key: "launch.sales.inbox", state: "soon" })).toMatchObject({ ok: false, field: "reason" });
    expect(await setRelease(admin, meta, { key: "nope", state: "on" })).toMatchObject({ ok: false });
  });
  it("hide a part from every business at once, show Soon, then release it", async () => {
    ok(await setRelease(admin, meta, { key: "launch.sales.inbox", state: "soon", reason: "Being finished" }));
    const o = await now(solo.owner);
    expect(partOn(o.partsOff, "launch.sales.inbox")).toBe(false);
    expect(o.partsSoon).toContain("launch.sales.inbox");
    expect(await lastAudit(null, "parts.release_changed")).toMatchObject({ reason: "Being finished" });
    // Someone it was switched off for by name isn't told it is coming.
    await adminOff(solo.t, ["launch.sales.inbox"]);
    expect((await now(solo.owner)).partsSoon).not.toContain("launch.sales.inbox");
    await adminOff(solo.t, []);
    ok(await setRelease(admin, meta, { key: "launch.sales.inbox", state: "off" }));
    expect((await now(solo.owner)).partsSoon).not.toContain("launch.sales.inbox");
    ok(await setRelease(admin, meta, { key: "launch.sales.inbox", state: "on" }));
    expect(partOn((await now(solo.owner)).partsOff, "launch.sales.inbox")).toBe(true);
  });
});
