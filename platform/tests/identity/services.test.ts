import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as B from "@/platform/business/commands";
import * as Calls from "@/products/launch/sales/calls";
import { member } from "@/platform/business/overview";
import { ForbiddenError } from "@/platform/identity/errors";
import { PERMISSIONS, can, servicesForRole, type Actor } from "@/platform/identity/permissions";
import { PERMISSION_SERVICES, SERVICES, readServices, serviceAllowed, servicePathAllowed, serviceList } from "@/platform/identity/services";
import { createSession, getSession } from "@/platform/identity/sessions";
import { authorize } from "@/shared/security/guard";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { makeTenant, makeUser, PLATFORM_ACTOR } from "../../../tests/helpers/fixtures";

/**
 * Per-person services (migration 0090): the owner chooses what each person may use. Isolation and permission tests
 * first: who can set them, what the database refuses on its own, that a switched-off service is refused on the server
 * (permission, section of the app, calls and texts), and that owners and people never limited keep everything.
 */

const meta = { ip: "203.0.113.31", userAgent: "vitest" };
const ALL = { prove: true, launch: true, run: true, sms: true };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const lastAudit = async (tenant: string, action: string) => (await db("select * from platform.audit_log where tenant_id = $1 and action = $2 order by id desc limit 1", [tenant, action]))[0];

let tenant: string, other: string, owner: Actor, rep: Actor, lead: Actor, otherOwner: Actor;

beforeAll(async () => {
  tenant = await makeTenant("Services Co " + randomUUID().slice(0, 4));
  other = await makeTenant("Other Co " + randomUUID().slice(0, 4));
  await db("update identity.tenants set products = $2 where id = any($1::uuid[])", [[tenant, other], ALL]);
  owner = { userId: await makeUser(tenant, "owner"), tenantId: tenant, role: "owner", products: ALL };
  rep = { userId: await makeUser(tenant, "sales"), tenantId: tenant, role: "sales", products: ALL };
  lead = { userId: await makeUser(tenant, "marketing_lead"), tenantId: tenant, role: "marketing_lead", products: ALL };
  otherOwner = { userId: await makeUser(other, "owner"), tenantId: other, role: "owner", products: ALL };
});

describe("service rules (no database)", () => {
  it("say which services every permission belongs to", () => {
    for (const p of PERMISSIONS) expect(PERMISSION_SERVICES).toHaveProperty(p);
  });

  it("only take away: no list means everything the role and business allow", () => {
    expect(can({ ...rep, services: null }, "sales.workspace", { tenantId: tenant })).toBe(true);
    expect(can({ ...rep, services: undefined }, "texting.send", { tenantId: tenant })).toBe(true);
    expect(can({ ...rep, services: ["sales"] }, "texting.send", { tenantId: tenant })).toBe(false);
    expect(can({ ...rep, services: ["sales"] }, "calls.make", { tenantId: tenant })).toBe(false);
    expect(can({ ...rep, services: ["sales", "voice"] }, "calls.make", { tenantId: tenant })).toBe(true);
    expect(can({ ...rep, services: [] }, "sales.workspace", { tenantId: tenant })).toBe(false);
    // Services never widen a role: a rep given research still can't open it.
    expect(can({ ...rep, services: ["research"] }, "research.workspace", { tenantId: tenant })).toBe(false);
    // Account, team and billing belong to no service.
    expect(can({ ...rep, services: [] }, "business.read_own", { tenantId: tenant })).toBe(true);
    expect(serviceAllowed(["research"], "playbooks.read")).toBe(true);
  });

  it("keep a person out of sections they weren't given", () => {
    expect(servicePathAllowed(["research"], "/sales/floor")).toBe(false);
    expect(servicePathAllowed(["sales"], "/sales/floor")).toBe(true);
    expect(servicePathAllowed(["marketing"], "/marketing/experiments/x")).toBe(false);
    expect(servicePathAllowed(["research"], "/marketing/experiments/x")).toBe(true);
    expect(servicePathAllowed(["research"], "/marketing/campaigns")).toBe(false);
    expect(servicePathAllowed(["research"], "/marketing")).toBe(true);
    expect(servicePathAllowed(["sales"], "/app/today")).toBe(false);
    expect(servicePathAllowed([], "/app/account")).toBe(true);
    expect(servicePathAllowed(null, "/sales")).toBe(true);
  });

  it("offer only services the business has and the role can use", () => {
    expect(servicesForRole("sales", ALL)).toEqual(["sales", "voice", "sms"]);
    // Every department sends from its own SMS area, so every role that may send is offered Texting.
    expect(servicesForRole("marketing_lead", ALL)).toEqual(["sms", "research", "marketing"]);
    expect(servicesForRole("sales_manager", ALL)).toEqual(["sales", "voice", "sms"]);
    expect(servicesForRole("research", ALL)).toEqual(["sms", "research"]);
    expect(servicesForRole("sales", { prove: false, launch: true, run: false, sms: false })).toEqual(["sales", "voice"]);
    expect(servicesForRole("front_desk", ALL)).toEqual(["sms"]);
    expect(servicesForRole("front_desk", { prove: false, launch: true, run: false, sms: false })).toEqual([]);
  });

  it("read stored lists safely: unknown names are dropped, so a bad row can only take away", () => {
    expect(readServices(null)).toBeNull();
    expect(readServices(["voice", "nope", "sales"])).toEqual(["sales", "voice"]);
    expect(readServices("sales")).toEqual([]);
    expect(serviceList(null)).toBe("Everything");
    expect(serviceList([])).toBe("None");
    expect(SERVICES).toHaveLength(6);
  });
});

describe("choosing someone's services", () => {
  it("is owner-only on the server, before touching data", async () => {
    await expect(B.setServices(rep, meta, { id: lead.userId, services: [] })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(B.setServices(lead, meta, { id: rep.userId, services: [] })).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("can't reach another business's people", async () => {
    expect(await B.setServices(otherOwner, meta, { id: rep.userId, services: [] })).toEqual({ ok: false, error: "That person isn’t in your business." });
  });

  it("never limits an owner, and nobody chooses their own", async () => {
    expect(await B.setServices(owner, meta, { id: owner.userId, services: [] })).toMatchObject({ ok: false, error: "Nobody chooses their own services." });
    const co = await makeUser(tenant, "owner");
    expect(await B.setServices(owner, meta, { id: co, services: [] })).toMatchObject({ ok: false, error: "Owners always have every service your business has." });
  });

  it("refuses names that aren't services", async () => {
    expect(await B.setServices(owner, meta, { id: rep.userId, services: ["admin" as never] })).toMatchObject({ ok: false });
  });

  it("saves, audits in the same transaction, and reaches the person's next request", async () => {
    const r = await B.setServices(owner, meta, { id: rep.userId, services: ["sales", "voice"] });
    expect(r).toMatchObject({ ok: true, data: { services: ["sales", "voice"] } });
    expect((await lastAudit(tenant, "team.services_changed"))?.metadata).toMatchObject({ before: "Everything", after: "Sales, Calls" });
    expect((await db("select type from platform.events_outbox where tenant_id = $1 and type = 'user.services_changed'", [tenant])).length).toBeGreaterThan(0);
    const { token } = await createSession(rep.userId, { ...meta, mfaPassed: true });
    expect((await getSession(token))?.services).toEqual(["sales", "voice"]);
    // The owner's Team page shows what was saved.
    const m = await withTenant({ tenantId: tenant, userId: owner.userId, role: "owner" }, (q) => member(q, tenant, rep.userId));
    expect(m?.services).toEqual(["sales", "voice"]);
  });

  it("stores 'everything' as no limit, so products added later reach them", async () => {
    expect(await B.setServices(owner, meta, { id: rep.userId, services: ["sales", "voice", "sms"] })).toMatchObject({ ok: true, data: { services: null } });
    // Since 22 Dec 2026 a department outside the role is given with its job (decision 0007, platform/tests/identity/jobs.test.ts).
    // AI agents stay with owners, so they are dropped rather than stored.
    expect(await B.setServices(owner, meta, { id: rep.userId, services: ["sales", "research", "agents"] })).toMatchObject({ ok: true, data: { services: ["sales", "research"] } });
    // Back to selling only, for the tests below.
    expect(await B.setServices(owner, meta, { id: rep.userId, services: ["sales"] })).toMatchObject({ ok: true, data: { services: ["sales"] } });
  });

  it("is refused by the database for anyone but the owner, and for owners themselves", async () => {
    // A rep writing straight to the table (no app code in between).
    await expect(withTenant({ tenantId: tenant, userId: rep.userId, role: "sales" }, (q) =>
      q.query("update identity.users set services = null where id = $1", [rep.userId]))).rejects.toThrow(/Only an owner/);
    await expect(withTenant({ tenantId: tenant, userId: owner.userId, role: "owner" }, (q) =>
      q.query("update identity.users set services = '{}' where id = $1", [owner.userId]))).rejects.toThrow(/Owners always have/);
    await expect(db("update identity.users set services = '{sales,sales}' where id = $1", [rep.userId])).rejects.toThrow(/users_services_valid/);
    await expect(db("update identity.users set services = '{admin}' where id = $1", [rep.userId])).rejects.toThrow(/users_services_valid/);
  });

  it("starts over at 'everything' when the owner changes someone's role", async () => {
    const u = await makeUser(tenant, "sales");
    expect(await B.setServices(owner, meta, { id: u, services: ["sales"] })).toMatchObject({ ok: true });
    expect(await B.changeRole(owner, meta, { id: u, role: "marketing_lead" })).toMatchObject({ ok: true });
    expect((await db<{ services: string[] | null }>("select services from identity.users where id = $1", [u]))[0].services).toBeNull();
    expect((await lastAudit(tenant, "team.role_changed"))?.metadata).toMatchObject({ label: expect.stringContaining("services reset") });
  });

  it("ignores a stale list on someone later made owner", async () => {
    const u = await makeUser(tenant, "sales");
    await db("update identity.users set services = '{}' where id = $1", [u]);
    await db("update identity.users set role = 'owner' where id = $1", [u]);
    const { token } = await createSession(u, { ...meta, mfaPassed: true });
    expect((await getSession(token))?.services).toBeNull();
  });
});

describe("a switched-off service is refused on the server", () => {
  it("keeps a person without Sales out of the sales app, and audits the refusal", async () => {
    const u = await makeUser(tenant, "sales");
    expect(await B.setServices(owner, meta, { id: u, services: [] })).toMatchObject({ ok: true });
    const { token } = await createSession(u, { ...meta, mfaPassed: true });
    await expect(authorize(token, "business.read_own", { ...meta, path: "/sales/floor" })).rejects.toBeInstanceOf(ForbiddenError);
    expect((await lastAudit(tenant, "security.permission_denied"))?.metadata).toMatchObject({ reason: "service_off", path: "/sales/floor" });
    await expect(authorize(token, "sales.workspace", { ...meta, path: "/app" })).rejects.toBeInstanceOf(ForbiddenError);
    // Their account page still opens.
    expect(await authorize(token, "business.read_own", { ...meta, path: "/app/account" })).toMatchObject({ userId: u, services: [] });
  });

  it("refuses calls and texts with words the person can act on", async () => {
    const me: Actor = { ...rep, services: ["sales"] };
    expect(await Calls.startCall(me, meta, { leadId: randomUUID() })).toEqual({ ok: false, error: "Calls aren’t turned on for you. Ask your owner if you need them." });
    expect(await Calls.sendText(me, meta, { leadId: randomUUID(), body: "Hi" })).toEqual({ ok: false, error: "Texting isn’t turned on for you. Ask your owner if you need it." });
  });
});
