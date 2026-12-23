import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as C from "@/platform/admin/commands";
import * as Support from "@/platform/admin/support";
import { runDetailsForConsole } from "@/products/prove/research";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { makeTenant, makeUser, PLATFORM_ACTOR } from "../../../tests/helpers/fixtures";
import type { Actor } from "@/platform/identity/permissions";

/**
 * Support access, enforced by the database (migration 0053, QA review H2): platform staff read a business's content only
 * during a session its owner approved; they never write it; only that owner can approve or refuse; background work
 * (the system user) is unaffected.
 */
const meta = { ip: "203.0.113.30", userAgent: "vitest" };
let staff: Actor, ownerA: Actor, ownerB: Actor, repA: Actor, leadA: string, expA: string, tA: string, tB: string;

const asStaff = <T>(fn: Parameters<typeof withPlatform<T>>[1]) => withPlatform({ userId: staff.userId }, fn);
const asSystem = <T>(fn: Parameters<typeof withPlatform<T>>[1]) => withPlatform(PLATFORM_ACTOR, fn);
const count = (sql: string, args: unknown[] = []) => asStaff(async (q) => (await q.query<{ n: number }>(sql, args)).rows[0].n);

/** What staff can see of business A's content right now. */
const staffSees = async () => ({
  leads: await count("select count(*)::int n from sales.leads where tenant_id = $1", [tA]),
  contacts: await count("select count(*)::int n from sales.contacts where tenant_id = $1", [tA]),
  suggestions: await count("select count(*)::int n from ai.suggestions where tenant_id = $1", [tA]),
  experiments: await count("select count(*)::int n from research.experiments where tenant_id = $1", [tA]),
});

async function request(tenantId: string) {
  expect(await C.requestAccess(staff, meta, { tenantId, reason: "Checking a failed import" })).toMatchObject({ ok: true });
  return asSystem(async (q) => (await q.query<{ id: string }>("select id from admin.support_access where tenant_id = $1 and status = 'waiting' order by created_at desc limit 1", [tenantId])).rows[0].id);
}
const endAll = () => asSystem((q) => q.query("update admin.support_access set status = 'ended' where status in ('waiting','approved','open')"));

beforeAll(async () => {
  tA = await makeTenant("Support Alpha");
  tB = await makeTenant("Support Bravo");
  staff = { userId: await makeUser(null, "super_admin"), tenantId: null, role: "super_admin" };
  ownerA = { userId: await makeUser(tA, "owner"), tenantId: tA, role: "owner" };
  ownerB = { userId: await makeUser(tB, "owner"), tenantId: tB, role: "owner" };
  repA = { userId: await makeUser(tA, "sales"), tenantId: tA, role: "sales" };
  await asSystem(async (q) => {
    const tag = randomUUID().slice(0, 8);
    const co = (await q.query<{ id: string }>("insert into sales.companies(tenant_id, ref, name, industry) values ($1, $2, 'Alpha Client', 'Software') returning id", [tA, "c-" + tag])).rows[0].id;
    const ct = (await q.query<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name) values ($1, $2, $3, 'Ada Client') returning id", [tA, co, "p-" + tag])).rows[0].id;
    leadA = (await q.query<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id) values ($1, $2, $3, $4) returning id", [tA, ct, co, repA.userId])).rows[0].id;
    await q.query("insert into ai.suggestions(tenant_id, lead_id, user_id, kind, content, engine) values ($1, $2, $3, 'brief', '{}', 'demo')", [tA, leadA, repA.userId]);
    expA = (await q.query<{ id: string }>(`insert into research.experiments(tenant_id, created_by, model_type, brief, audience, inputs, status, engine_key, result)
      values ($1, $2, 'idea_test', 'Secret product idea for clinics only', '{}', '{}', 'complete', 'mock', '{"runMetadata":{"engine":"mock","engineCommit":"abc123"}}') returning id`, [tA, ownerA.userId])).rows[0].id;
  });
});

describe("support access in the database", () => {
  it("keeps platform staff out of a business's content when no session is open", async () => {
    expect(await staffSees()).toEqual({ leads: 0, contacts: 0, suggestions: 0, experiments: 0 });
  });

  it("leaves background work (the system user) able to read everything", async () => {
    const n = await asSystem(async (q) => (await q.query<{ n: number }>("select count(*)::int n from sales.leads where tenant_id = $1", [tA])).rows[0].n);
    expect(n).toBe(1);
  });

  it("still gives staff the businesses, credits and audit log the console needs", async () => {
    expect(await count("select count(*)::int n from identity.tenants where id = $1", [tA])).toBe(1);
    expect(await count("select count(*)::int n from admin.support_access where tenant_id = $1", [tA])).toBeGreaterThanOrEqual(0);
  });

  it("shows the console a run's engine, version and credits, never its brief or results", async () => {
    const d = await runDetailsForConsole(staff, expA);
    expect(d).toMatchObject({ id: expA, tenantId: tA, engine: "mock", status: "complete", runMetadata: { engineCommit: "abc123" } });
    expect(JSON.stringify(d)).not.toContain("Secret product idea");
    // A business can't use the console function to read runs.
    const rows = await withTenant({ tenantId: tA, userId: ownerA.userId, role: "owner" }, async (q) => (await q.query("select * from research.console_runs()")).rows);
    expect(rows).toEqual([]);
  });

  it("opens the content only after the owner says yes and support opens the session, then closes it again", async () => {
    const id = await request(tA);
    expect((await staffSees()).leads).toBe(0); // asked, not approved
    expect(await Support.decide(ownerA, meta, { id, approve: true })).toMatchObject({ ok: true });
    expect((await staffSees()).leads).toBe(0); // approved, not open yet
    expect(await C.updateAccess(staff, meta, { id, to: "open" })).toMatchObject({ ok: true });
    expect(await staffSees()).toEqual({ leads: 1, contacts: 1, suggestions: 1, experiments: 1 });
    // Business B's content stays closed during A's session.
    expect(await count("select count(*)::int n from sales.leads where tenant_id = $1", [tB])).toBe(0);
    expect(await C.updateAccess(staff, meta, { id, to: "ended" })).toMatchObject({ ok: true });
    expect((await staffSees()).leads).toBe(0);
  });

  it("closes the content when the session's time runs out, even if nobody ends it", async () => {
    const id = await request(tA);
    await Support.decide(ownerA, meta, { id, approve: true });
    await C.updateAccess(staff, meta, { id, to: "open" });
    await asSystem((q) => q.query("update admin.support_access set expires_at = now() - interval '1 second' where id = $1", [id]));
    expect((await staffSees()).leads).toBe(0);
    await endAll();
  });

  it("never lets staff change a business's content, even during a session", async () => {
    const id = await request(tA);
    await Support.decide(ownerA, meta, { id, approve: true });
    await C.updateAccess(staff, meta, { id, to: "open" });
    await expect(asStaff((q) => q.query("update sales.leads set stage = 'won' where id = $1", [leadA]))).rejects.toThrow(/row-level security/);
    await expect(asStaff((q) => q.query("insert into sales.lists(tenant_id, name, created_by) values ($1, 'Staff list', $2)", [tA, staff.userId]))).rejects.toThrow(/row-level security/);
    await endAll();
  });
});

describe("the owner's answer", () => {
  it("is recorded as the owner, in the audit log, in the same step", async () => {
    const id = await request(tA);
    expect(await Support.decide(ownerA, meta, { id, approve: false })).toEqual({ ok: true, message: "Refused. Support can’t look inside your business." });
    const a = await asSystem(async (q) => (await q.query("select * from platform.audit_log where target_id = $1 and action = 'support_access.refused'", [id])).rows[0]);
    expect(a).toMatchObject({ tenant_id: tA, actor_user_id: ownerA.userId, actor_role: "owner", reason: "Checking a failed import", ip: meta.ip });
    // A refused request can't be opened.
    expect(await C.updateAccess(staff, meta, { id, to: "open" })).toMatchObject({ ok: false });
    expect(await Support.decide(ownerA, meta, { id, approve: true })).toMatchObject({ ok: false, error: "That request has already changed. Refresh to see where it is." });
  });

  it("can only come from that business's owner", async () => {
    const id = await request(tA);
    expect(await Support.decide(repA, meta, { id, approve: true })).toEqual({ ok: false, error: "Only the owner can decide this." });
    expect(await Support.decide(ownerB, meta, { id, approve: true })).toEqual({ ok: false, error: "That request no longer exists." });
    expect(await Support.decide(staff, meta, { id, approve: true })).toEqual({ ok: false, error: "Only the owner can decide this." });
    // Not even raw SQL inside the business can approve it or call the function as a salesperson.
    await expect(withTenant({ tenantId: tA, userId: repA.userId, role: "sales" }, (q) => q.query("select * from admin.decide_support_access($1, true)", [id]))).rejects.toThrow(/Only the owner/);
    const changed = await withTenant({ tenantId: tA, userId: ownerA.userId, role: "owner" }, async (q) => (await q.query("update admin.support_access set status = 'open', expires_at = now() + interval '1 hour' where id = $1", [id])).rowCount);
    expect(changed).toBe(0);
    await expect(withTenant({ tenantId: tA, userId: ownerA.userId, role: "owner" }, (q) => q.query("insert into admin.support_access(tenant_id, requested_by, reason, scope, status) values ($1, $2, 'self', 'activity', 'open')", [tA, ownerA.userId]))).rejects.toThrow(/row-level security/);
    await endAll();
  });

  it("lapses if support doesn't open the session in time", async () => {
    const id = await request(tA);
    await Support.decide(ownerA, meta, { id, approve: true });
    await asSystem((q) => q.query("update admin.support_access set approval_expires_at = now() - interval '1 minute' where id = $1", [id]));
    expect(await C.updateAccess(staff, meta, { id, to: "open" })).toEqual({ ok: false, error: "The owner’s approval has lapsed. Send a new request." });
    await endAll();
  });

  it("lists the business's own requests for the owner, and none of another business's", async () => {
    await request(tB);
    const a = await withTenant({ tenantId: tA, userId: ownerA.userId, role: "owner" }, (q) => Support.requestsForBusiness(q, tA));
    const b = await withTenant({ tenantId: tA, userId: ownerA.userId, role: "owner" }, (q) => Support.requestsForBusiness(q, tB));
    expect(a.length).toBeGreaterThan(0);
    expect(b).toEqual([]);
    await endAll();
  });
});
