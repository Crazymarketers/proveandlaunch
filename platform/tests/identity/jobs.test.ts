import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import { businessMenu } from "@/components/menu/business-menu";
import * as C from "@/platform/admin/commands";
import * as B from "@/platform/business/commands";
import { actingRole, alsoRolesFor, getUser, jobsOf, sells } from "@/platform/identity";
import { createSession } from "@/platform/identity/sessions";
import { ForbiddenError } from "@/platform/identity/errors";
import { can, type Actor, type Role } from "@/platform/identity/permissions";
import { authorize } from "@/shared/security/guard";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { makeTenant, makeUser, PLATFORM_ACTOR } from "../../../tests/helpers/fixtures";

/**
 * One person, several jobs (owner, 22 Dec 2026, decision 0007, migration 0125): switching a service on for someone
 * gives them that department's job. Isolation and permissions first: only their owner can, never for themselves; each
 * request acts in one job they hold; and nothing they weren't given opens.
 */

const meta = { ip: "203.0.113.126", userAgent: "vitest jobs" };
const ALL = { prove: true, launch: true, run: true, sms: true };
const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const asBiz = (a: Actor) => ({ tenantId: a.tenantId!, userId: a.userId, role: a.role as "owner" });
const person = async (t: string, role: Role): Promise<Actor> => ({ userId: await makeUser(t, role), tenantId: t, role, products: ALL, partsOff: [] });
const at = async (a: Actor, path: string, perm: "business.read_own" | "sales.workspace" | "research.workspace" | "marketing.approve" = "business.read_own") =>
  authorize((await createSession(a.userId, { ...meta, mfaPassed: true })).token, perm, { ...meta, path });
const jobs = async (a: Actor) => (await withPlatform(PLATFORM_ACTOR, (q) => getUser(q, a.userId)))!.jobs;

let t: string, owner: Actor, other: Actor;
beforeAll(async () => {
  t = await makeTenant("Jobs Co " + randomUUID().slice(0, 4));
  const o = await makeTenant("Jobs Other " + randomUUID().slice(0, 4));
  await db("update identity.tenants set products = $2 where id = any($1::uuid[])", [[t, o], ALL]);
  owner = await person(t, "owner"); other = await person(o, "owner");
});

describe("the rules (no database)", () => {
  it("never read a job nobody may hold", () => {
    expect(jobsOf("front_desk", ["sales", "owner", "super_admin", "nonsense", null])).toEqual(["front_desk", "sales"]);
    expect(jobsOf("owner", ["sales"])).toEqual(["owner"]);
    expect(jobsOf("sales", null)).toEqual(["sales"]);
  });
  it("act in the job the section belongs to, and only one they hold", () => {
    const all: Role[] = ["front_desk", "sales_manager", "co_admin_research", "marketing_member"];
    expect(actingRole(all, "business.read_own", "/sales/pipeline")).toBe("sales_manager");
    expect(actingRole(all, "business.read_own", "/marketing/experiments/1")).toBe("co_admin_research");
    expect(actingRole(all, "business.read_own", "/marketing/campaigns")).toBe("marketing_member");
    expect(actingRole(all, "business.read_own", "/app/account")).toBe("front_desk");
    // Without a path, whichever of them may do it; if none may, the main role is refused as before.
    expect(actingRole(all, "sales.workspace")).toBe("sales_manager");
    expect(actingRole(all, "billing.manage", "/app/billing")).toBe("front_desk");
    expect(actingRole(["sales"], "research.workspace", "/marketing/research")).toBe("sales");
  });
  it("add only what is missing, and one level per department", () => {
    expect(alsoRolesFor("sales", ["sales", "voice", "sms"], [], ALL)).toEqual([]);
    expect(alsoRolesFor("sales", ["sales", "research", "marketing"], [], ALL)).toEqual(["research", "marketing_member"]);
    expect(alsoRolesFor("front_desk", ["sales", "research"], ["sales_manager", "co_admin_sales", "co_admin_research"], ALL)).toEqual(["sales_manager", "co_admin_research"]);
    // The main role's own department is changed with Change role, and a level alone switches nothing on.
    expect(alsoRolesFor("sales", ["sales"], ["co_admin_sales", "marketing_lead"], ALL)).toEqual([]);
    expect(alsoRolesFor("marketing_lead", ["research", "marketing"], [], ALL)).toEqual([]);
  });
});

describe("who may give a job", () => {
  it("only the person's own owner, never themselves", async () => {
    const p = await person(t, "sales"), lead = await person(t, "marketing_lead");
    for (const a of [p, lead]) await expect(B.setServices(a, meta, { id: p.userId, services: ["sales", "research"] })).rejects.toBeInstanceOf(ForbiddenError);
    expect((await B.setServices(other, meta, { id: p.userId, services: ["research"] })).ok).toBe(false);
    expect((await B.setServices(owner, meta, { id: owner.userId, services: ["sales"] })).ok).toBe(false);
    expect(await jobs(p)).toEqual(["sales"]);
  });
  it("the database refuses the same by itself, and refuses owner as a second job", async () => {
    const p = await person(t, "sales");
    const set = (a: Actor, id: string, r: string[]) => withTenant(asBiz(a), (q) => q.query("update identity.users set also_roles = $2 where id = $1", [id, r]));
    await expect(set(p, p.userId, ["marketing_lead"])).rejects.toThrow();
    await expect(set(owner, owner.userId, ["sales"])).rejects.toThrow(/Owners always/);
    expect((await set(other, p.userId, ["research"])).rowCount).toBe(0);
    await expect(set(owner, p.userId, ["owner"])).rejects.toThrow(/users_also_roles_valid/);
    await expect(set(owner, p.userId, ["super_admin"])).rejects.toThrow(/users_also_roles_valid/);
  });
});

describe("one person with everything on", () => {
  it("opens every department's section, in that department's job, from one menu", async () => {
    const p = await person(t, "front_desk");
    await expect(at(p, "/sales", "sales.workspace")).rejects.toBeInstanceOf(ForbiddenError);
    expect(await B.setServices(owner, meta, { id: p.userId, services: ["sales", "voice", "sms", "research", "marketing"], levels: ["sales_manager", "co_admin_research", "marketing_lead"] })).toMatchObject({ ok: true });
    expect((await at(p, "/sales/pipeline")).role).toBe("sales_manager");
    expect(can(await at(p, "/sales/pipeline"), "calls.make", { tenantId: t })).toBe(true);
    expect((await at(p, "/marketing/approvals", "marketing.approve")).role).toBe("marketing_lead");
    expect((await at(p, "/marketing/research", "research.workspace")).tenantId).toBe(t);
    expect(businessMenu(await at(p, "/sms")).map((s) => s.label)).toEqual(["Prove", "Launch", "Messaging"]);
    // Never the owner's own pages or agents.
    const a = await at(p, "/app/account");
    for (const x of ["billing.manage", "team.manage", "business.settings", "run.workspace"] as const) expect(can(a, x, { tenantId: t }), x).toBe(false);
    const log = (await db<{ metadata: { after: string } }>("select metadata from platform.audit_log where tenant_id = $1 and action = 'team.jobs_changed' and target_id = $2", [t, p.userId]))[0];
    expect(log.metadata.after).toBe("Front desk + Sales manager + Co-admin · Research + Marketing lead");
  });

  it("switching a department off takes the job away and hands over open leads", async () => {
    const p = await person(t, "research");
    await B.setServices(owner, meta, { id: p.userId, services: ["sales", "research"] });
    expect(await jobs(p)).toEqual(["research", "sales"]);
    expect(sells({ role: "research", jobs: await jobs(p) })).toBe(true);
    const [co] = await db<{ id: string }>("insert into sales.companies(tenant_id, ref, name, industry) values ($1, $2, 'Lead Co', 'Software') returning id", [t, randomUUID()]);
    const [ct] = await db<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name) values ($1, $2, $3, 'Lead Person') returning id", [t, co.id, randomUUID()]);
    const [ld] = await db<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id) values ($1, $2, $3, $4) returning id", [t, ct.id, co.id, p.userId]);
    expect(await B.setServices(owner, meta, { id: p.userId, services: ["research"] })).toMatchObject({ ok: true });
    expect(await jobs(p)).toEqual(["research"]);
    expect((await db<{ owner_id: string }>("select owner_id from sales.leads where id = $1", [ld.id]))[0].owner_id).toBe(owner.userId);
    await expect(at(p, "/sales", "sales.workspace")).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("marketing alone doesn't bring research with it", async () => {
    const p = await person(t, "sales");
    await B.setServices(owner, meta, { id: p.userId, services: ["sales", "marketing"] });
    expect((await at(p, "/marketing/campaigns")).role).toBe("marketing_member");
    await expect(at(p, "/marketing/research", "research.workspace")).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("agents can't be switched on for staff, and a new main role starts clean", async () => {
    const p = await person(t, "sales");
    await B.setServices(owner, meta, { id: p.userId, services: ["sales", "research", "agents"] });
    expect(can({ ...(await at(p, "/sales")), role: "sales" }, "run.workspace", { tenantId: t })).toBe(false);
    await B.changeRole(owner, meta, { id: p.userId, role: "marketing_member" });
    expect(await jobs(p)).toEqual(["marketing_member"]);
  });

  it("a role change says in the log which jobs went", async () => {
    const p = await person(t, "sales");
    await B.setServices(owner, meta, { id: p.userId, services: ["sales", "research"] });
    await B.changeRole(owner, meta, { id: p.userId, role: "sales_manager" });
    const rows = await db<{ metadata: { before: string; after: string } }>("select metadata from platform.audit_log where action = 'team.jobs_changed' and target_id = $1 order by id desc limit 1", [p.userId]);
    expect(rows[0].metadata).toMatchObject({ before: "Sales + Research", after: "Sales manager" });
  });

  it("jobs don't come back when someone stops being the owner (S-424)", async () => {
    const co = await makeTenant("Jobs Owner Co");
    await db("update identity.tenants set products = $2 where id = $1", [co, ALL]);
    const a = await person(co, "owner"), b = await person(co, "sales");
    const name = (await db<{ name: string }>("select name from identity.tenants where id = $1", [co]))[0].name;
    await B.setServices(a, meta, { id: b.userId, services: ["sales", "marketing"], levels: ["marketing_lead"], partsOff: ["launch.sales.inbox"] });
    expect(await jobs(b)).toEqual(["sales", "marketing_lead"]);
    const admin: Actor = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
    for (const id of [b.userId, a.userId]) expect(await C.changeOwner(admin, meta, { tenantId: co, newOwnerId: id, reason: "Testing ownership", typed: name })).toMatchObject({ ok: true });
    expect(await jobs(b)).toEqual(["sales"]);
    expect((await db("select services, parts_off, also_roles from identity.users where id = $1", [b.userId]))[0]).toEqual({ services: null, parts_off: null, also_roles: null });
    await expect(at(b, "/marketing/approvals", "marketing.approve")).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("a job whose product is off is kept, not dropped behind the owner's back (S-427)", async () => {
    const co = await makeTenant("Jobs Paused Co");
    await db("update identity.tenants set products = $2 where id = $1", [co, ALL]);
    const o = await person(co, "owner"), p = await person(co, "research");
    await B.setServices(o, meta, { id: p.userId, services: ["sales", "voice", "research", "sms"], levels: ["sales_manager"] });
    await db("update identity.tenants set products = $2 where id = $1", [co, { ...ALL, launch: false }]);
    await B.setServices(o, meta, { id: p.userId, services: ["research"] });
    expect(await jobs(p)).toEqual(["research", "sales_manager"]);
    await expect(at(p, "/sales", "sales.workspace")).rejects.toBeInstanceOf(ForbiddenError);
    await db("update identity.tenants set products = $2 where id = $1", [co, ALL]);
    expect((await at(p, "/sales", "sales.workspace")).role).toBe("sales_manager");
  });

  it("each job still sees only what that department may in the database", async () => {
    const p = await person(t, "marketing_member");
    await B.setServices(owner, meta, { id: p.userId, services: ["sales", "marketing", "research"] });
    const count = async (path: string, table: string) => { const a = await at(p, path); return withTenant(asBiz(a), async (q) => (await q.query(`select 1 from ${table} limit 1`)).rowCount); };
    // A saved search is sales work: the owner of it can't read it from the marketing side, and can from the sales side.
    await db("insert into sales.saved_searches(tenant_id, name, filters, created_by) values ($1, 'Mine', '{\"industry\":\"Software\"}', $2)", [t, p.userId]);
    expect(await count("/marketing/campaigns", "sales.saved_searches")).toBe(0);
    expect(await count("/sales/prospects", "sales.saved_searches")).toBe(1);
  });
});
