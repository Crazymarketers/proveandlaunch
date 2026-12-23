import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import * as M from "@/products/launch/marketing";
import { ForbiddenError } from "@/platform/identity/errors";
import type { Actor } from "@/platform/identity/permissions";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { PLATFORM_ACTOR, makeTenant, makeUser, twoTenants } from "../../../../tests/helpers/fixtures";

const db = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => withPlatform(PLATFORM_ACTOR, async (q) => (await q.query(sql, args)).rows as T[]);
const ok = <T>(r: M.Result<T>): T => { if (!r.ok) throw new Error(r.error); return r.data; };
const ctx = (a: Actor) => ({ tenantId: a.tenantId!, userId: a.userId, role: a.role as Exclude<Actor["role"], "super_admin"> });

async function seedOutcomes(t: string, rep: string, outcomes: string[]) {
  const co = (await db<{ id: string }>("insert into sales.companies(tenant_id, ref, name, industry) values ($1, $2, 'Acme', 'Dental') returning id", [t, "r-" + randomUUID()]))[0].id;
  const ct = (await db<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name) values ($1, $2, $3, 'Pat Example') returning id", [t, co, "c-" + randomUUID()]))[0].id;
  const ld = (await db<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id) values ($1, $2, $3, $4) returning id", [t, ct, co, rep]))[0].id;
  for (const o of outcomes) await db("insert into sales.activities(tenant_id, lead_id, user_id, kind, outcome, notes) values ($1, $2, $3, 'call', $4, 'Said the price was steep')", [t, ld, rep, o]);
}

let t: string, owner: Actor, lead: Actor, member: Actor, rep: Actor;
beforeAll(async () => {
  t = await makeTenant("Insight " + randomUUID().slice(0, 4));
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  lead = { userId: await makeUser(t, "marketing_lead"), tenantId: t, role: "marketing_lead" };
  member = { userId: await makeUser(t, "marketing_member"), tenantId: t, role: "marketing_member" };
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  await seedOutcomes(t, rep.userId, ["too_expensive", "too_expensive", "too_expensive", "interested", "not_now"]);
  // Another business's outcomes never count.
  const o = await makeTenant("Other " + randomUUID().slice(0, 4));
  await seedOutcomes(o, await makeUser(o, "sales"), ["wrong_fit", "wrong_fit", "wrong_fit", "wrong_fit", "wrong_fit", "wrong_fit"]);
});

describe("summarised sales insight", () => {
  it("marketing sees percentages per outcome tag, and nothing about a call, lead or rep", async () => {
    for (const who of [lead, member, owner]) {
      const s = ok(await M.salesInsight(who, { days: 30 }));
      expect(s.total).toBe(5);
      expect(s.enough).toBe(true);
      expect(s.outcomes.find((x) => x.outcome === "too_expensive")).toEqual({ outcome: "too_expensive", label: "Too expensive", n: 3, pct: 60 });
      expect(s.outcomes.find((x) => x.outcome === "wrong_fit")?.n).toBe(0);
      expect(JSON.stringify(s)).not.toMatch(/Pat Example|Acme|steep|lead|rep/i);
    }
  });
  it("hides the breakdown when there are fewer than 5 outcomes", async () => {
    const t2 = await makeTenant("Small " + randomUUID().slice(0, 4));
    const l2: Actor = { userId: await makeUser(t2, "marketing_lead"), tenantId: t2, role: "marketing_lead" };
    await seedOutcomes(t2, await makeUser(t2, "sales"), ["too_expensive", "interested"]);
    const s = ok(await M.salesInsight(l2, { days: 30 }));
    expect(s).toEqual({ total: 2, enough: false, outcomes: [], minimum: 5, days: 30 });
  });
  it("salespeople don't get the marketing summary", async () => {
    await expect(M.salesInsight(rep, { days: 30 })).rejects.toBeInstanceOf(ForbiddenError);
  });
  it("the database summary answers nothing to a salesperson", async () => {
    expect((await withTenant(ctx(rep), (q) => q.query("select * from sales.outcome_summary(now() - interval '1 day', now() + interval '1 day')"))).rows).toEqual([]);
  });
});

describe("marketing can't read individual sales work, even if app code slipped", () => {
  const BLOCKED = ["sales.leads", "sales.activities", "sales.meetings", "sales.transfers", "sales.notifications", "sales.saved_searches",
    "ai.suggestions", "integrations.calls", "integrations.call_recordings", "integrations.texts", "integrations.outreach_enrolments",
    "integrations.agent_credentials", "integrations.user_connections"];
  let f: Awaited<ReturnType<typeof twoTenants>>;
  let mlead: Actor, mmember: Actor;
  beforeAll(async () => {
    f = await twoTenants();
    mlead = { userId: await makeUser(f.a, "marketing_lead"), tenantId: f.a, role: "marketing_lead" };
    mmember = { userId: await makeUser(f.a, "marketing_member"), tenantId: f.a, role: "marketing_member" };
  });
  it.each(BLOCKED)("marketing gets no rows from %s while the owner does", async (table) => {
    for (const who of [mlead, mmember]) {
      expect((await withTenant(ctx(who), (q) => q.query(`select * from ${table}`))).rows).toEqual([]);
    }
    if (!["integrations.user_connections", "sales.meetings"].includes(table)) {
      const own = await withTenant({ tenantId: f.a, userId: f.ownerA, role: "owner" }, (q) => q.query(`select count(*)::int n from ${table}`));
      expect(own.rows[0].n).toBeGreaterThan(0);
    }
  });
  it("marketing can still read prospect lists, to review buyer lists before they go to sales", async () => {
    expect((await withTenant(ctx(mlead), (q) => q.query("select * from sales.lists"))).rows.length).toBeGreaterThan(0);
  });
  it("marketing can't write a call or an activity either", async () => {
    await expect(withTenant(ctx(mlead), (q) => q.query("insert into sales.activities(tenant_id, lead_id, user_id, kind) select tenant_id, id, $1, 'note' from sales.leads limit 1", [mlead.userId])))
      .resolves.toMatchObject({ rowCount: 0 });
  });
});

describe("roles in the database", () => {
  it("CMO can't be stored any more", async () => {
    const t3 = await makeTenant("Roles " + randomUUID().slice(0, 4));
    await expect(db("insert into identity.users(tenant_id, email, name, role, password_hash, status) values ($1, $2, 'X', 'cmo', 'x', 'active')", [t3, `c-${randomUUID().slice(0, 6)}@example.test`])).rejects.toThrow();
  });
  it("a marketing lead can't change anyone's role, even past the app", async () => {
    await expect(withTenant(ctx(lead), (q) => q.query("update identity.users set role = 'marketing_lead' where id = $1", [member.userId]))).rejects.toThrow(/Only an owner/);
  });
  it("an owner can't make an owner in the database", async () => {
    await expect(withTenant(ctx(owner), (q) => q.query("update identity.users set role = 'owner' where id = $1", [member.userId]))).rejects.toThrow(/owners/);
  });
  it("a marketing lead can't invite people, even past the app", async () => {
    await expect(withTenant(ctx(lead), (q) => q.query("insert into identity.invitations(tenant_id, email, role, token_hash, invited_by, expires_at) values ($1, 'x@example.test', 'marketing_lead', $2, $3, now() + interval '1 day')",
      [t, randomUUID(), lead.userId]))).rejects.toThrow(/Only an owner/);
  });
});

describe("CMO migration", () => {
  it("moves every CMO and open CMO invite to marketing lead, with an audit row naming the old role", async () => {
    const { Client } = await import("pg");
    const c = new Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
    await c.connect();
    try {
      await c.query("begin");
      const t4 = (await c.query<{ id: string }>("insert into identity.tenants(name, slug) values ('Legacy', $1) returning id", ["legacy-" + randomUUID().slice(0, 6)])).rows[0].id;
      await c.query("alter table identity.users drop constraint users_role_check");
      await c.query("alter table identity.invitations drop constraint invitations_role_check");
      const u = (await c.query<{ id: string }>("insert into identity.users(tenant_id, email, name, role, password_hash, status) values ($1, $2, 'Casey CMO', 'cmo', 'x', 'active') returning id",
        [t4, `cmo-${randomUUID().slice(0, 6)}@example.test`])).rows[0].id;
      await c.query("insert into identity.invitations(tenant_id, email, role, token_hash, invited_by, expires_at) values ($1, 'new-cmo@example.test', 'cmo', $2, $3, now() + interval '7 days')", [t4, randomUUID(), u]);
      expect((await c.query("select identity.migrate_cmo_to_marketing_lead() n")).rows[0].n).toBe(1);
      expect((await c.query("select role from identity.users where id = $1", [u])).rows[0].role).toBe("marketing_lead");
      expect((await c.query("select role from identity.invitations where tenant_id = $1", [t4])).rows[0].role).toBe("marketing_lead");
      const a = (await c.query("select metadata from platform.audit_log where tenant_id = $1 and action = 'team.role_changed'", [t4])).rows[0].metadata;
      expect(a).toMatchObject({ before: "CMO", after: "Marketing lead" });
      expect((await c.query("select count(*)::int n from identity.users where role = 'cmo'")).rows[0].n).toBe(0);
    } finally {
      await c.query("rollback");
      await c.end();
    }
  });
});
