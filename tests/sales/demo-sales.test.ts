/**
 * The sales demo loader (shared/db/demo-sales.ts): it must load on the current schema, fill every sales screen's data
 * (companies, contacts, leads, activities, meetings, prospect lists), stay inside one business, never touch real rows,
 * and come out cleanly with --remove.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { Client } from "pg";
import { loadSalesDemo, removeSalesDemo } from "@/shared/db/demo-sales";
import * as S from "@/modules/sales";
import type { Actor } from "@/modules/identity/permissions";
import { makeTenant, makeUser } from "../helpers/fixtures";

/** Runs as the migration owner, like `npm run demo:sales`. */
async function asOwner<T>(fn: (c: Client) => Promise<T>): Promise<T> {
  const c = new Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
  await c.connect();
  try {
    await c.query("begin");
    const r = await fn(c);
    await c.query("commit");
    return r;
  } catch (e) {
    await c.query("rollback").catch(() => {});
    throw e;
  } finally {
    await c.end();
  }
}
const count = (t: string, sql: string) => asOwner(async (c) => Number((await c.query(sql, [t])).rows[0].n));

let t: string, other: string, realCompany: string, owner: Actor, rep: Actor;

beforeAll(async () => {
  t = await makeTenant("Demo Load " + Date.now());
  other = await makeTenant("Untouched " + Date.now());
  owner = { userId: await makeUser(t, "owner"), tenantId: t, role: "owner" };
  rep = { userId: await makeUser(t, "sales"), tenantId: t, role: "sales" };
  await makeUser(t, "sales");
  await makeUser(other, "owner");
  realCompany = await asOwner(async (c) => (await c.query("insert into sales.companies(tenant_id, ref, name, industry) values ($1, 'real:1', 'Real Co', 'Software') returning id", [t])).rows[0].id);
});

describe("sales demo loader", () => {
  it("loads leads, activities, meetings and prospect lists into one business", async () => {
    const r = await asOwner((c) => loadSalesDemo(c, t));
    expect(r.skipped).toBeUndefined();
    expect(r.leads).toBeGreaterThanOrEqual(13);
    expect(r.lists).toBeGreaterThanOrEqual(2);
    expect(await count(t, "select count(*) n from sales.leads where tenant_id = $1 and source = 'demo'")).toBe(r.leads);
    expect(await count(t, "select count(*) n from sales.activities a join sales.leads l on l.id = a.lead_id where a.tenant_id = $1 and l.source = 'demo'")).toBeGreaterThan(15);
    expect(await count(t, "select count(*) n from sales.meetings where tenant_id = $1 and demo")).toBe(r.meetings);
    expect(await count(t, "select count(*) n from sales.lists where tenant_id = $1 and name like '%(demo)'")).toBe(r.lists);
    expect(await count(t, "select count(*) n from sales.list_members m join sales.lists l on l.id = m.list_id where m.tenant_id = $1 and l.name like '%(demo)'")).toBeGreaterThan(10);
    // Every demo company is visibly fake.
    expect(await count(t, "select count(*) n from sales.companies where tenant_id = $1 and ref like 'demo:%' and (name not like '%(demo)' or website not like '%.example')")).toBe(0);
    expect(await count(other, "select count(*) n from sales.companies where tenant_id = $1")).toBe(0);
  });

  it("shows up on the sales screens for the owner and a salesperson", async () => {
    const lists = await S.lists(owner);
    if (!lists.ok) throw new Error(lists.error);
    expect(lists.data.map((l) => l.name)).toEqual(expect.arrayContaining(["Texas healthcare clinics (demo)", "Hiring this month (demo)", "Owner's follow-up list (demo)"]));
    const fl = await S.floor(rep);
    if (!fl.ok) throw new Error(fl.error);
    expect(fl.data.leads.length).toBeGreaterThan(0);
  });

  it("skips a second load and replaces the demo with reset", async () => {
    expect((await asOwner((c) => loadSalesDemo(c, t))).skipped).toMatch(/already/);
    const r = await asOwner((c) => loadSalesDemo(c, t, { reset: true }));
    expect(await count(t, "select count(*) n from sales.leads where tenant_id = $1 and source = 'demo'")).toBe(r.leads);
    expect(await count(t, "select count(*) n from sales.lists where tenant_id = $1 and name like '%(demo)'")).toBe(r.lists);
  });

  it("removes only the demo, leaving real rows", async () => {
    await asOwner((c) => removeSalesDemo(c, t));
    expect(await count(t, "select count(*) n from sales.companies where tenant_id = $1 and ref like 'demo:%'")).toBe(0);
    expect(await count(t, "select count(*) n from sales.lists where tenant_id = $1 and name like '%(demo)'")).toBe(0);
    expect(await count(t, "select count(*) n from integrations.calls where tenant_id = $1 and external_id like 'demo:%'")).toBe(0);
    expect(await asOwner(async (c) => (await c.query("select id from sales.companies where id = $1", [realCompany])).rowCount)).toBe(1);
  });
});
