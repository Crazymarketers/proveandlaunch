import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { withTenant, withPlatform, withSystem } from "@/shared/db/tenant";
import { makeTenant, makeUser, seedPriceBook, PLATFORM_ACTOR } from "../helpers/fixtures";

/**
 * Security review 2026-12-04 (migration 0031). Database-level defence in depth:
 * - a salesperson sees and changes only their own leads and what hangs off them, even if app code forgets a check;
 * - a business can't change its own status, products or plan terms, and only an owner changes its row;
 * - every table that holds a tenant_id is pinned to the current business by a policy (covers tables added later).
 */
let t: string, owner: string, rep1: string, rep2: string, lead1: string, contact2: string, call1: string;

beforeAll(async () => {
  await seedPriceBook();
  t = await makeTenant();
  owner = await makeUser(t, "owner");
  rep1 = await makeUser(t, "sales");
  rep2 = await makeUser(t, "sales");
  await withPlatform(PLATFORM_ACTOR, async (q) => {
    const tag = randomUUID().slice(0, 8);
    const co = (await q.query<{ id: string }>("insert into sales.companies(tenant_id, ref, name, industry) values ($1, $2, 'Rep Co', 'Software') returning id", [t, "r-" + tag])).rows[0].id;
    const c1 = (await q.query<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name) values ($1, $2, $3, 'One') returning id", [t, co, "c1-" + tag])).rows[0].id;
    contact2 = (await q.query<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name) values ($1, $2, $3, 'Two') returning id", [t, co, "c2-" + tag])).rows[0].id;
    lead1 = (await q.query<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id) values ($1, $2, $3, $4) returning id", [t, c1, co, rep1])).rows[0].id;
    await q.query("insert into sales.activities(tenant_id, lead_id, user_id, kind) values ($1, $2, $3, 'note')", [t, lead1, rep1]);
    await q.query("insert into ai.suggestions(tenant_id, lead_id, user_id, kind, content, engine) values ($1, $2, $3, 'brief', '{}', 'demo')", [t, lead1, rep1]);
    const num = (await q.query<{ id: string }>("insert into integrations.phone_numbers(tenant_id, provider_key, e164, status, monthly_credits, ordered_by) values ($1, 'Telnyx', $2, 'active', 20, $3) returning id",
      [t, "+1737" + String(Math.floor(Math.random() * 9e6) + 1e6), owner])).rows[0].id;
    call1 = (await q.query<{ id: string }>("insert into integrations.calls(tenant_id, lead_id, user_id, provider_key, external_id, number_id) values ($1, $2, $3, 'Telnyx', $4, $5) returning id",
      [t, lead1, rep1, "leg-" + tag, num])).rows[0].id;
    await q.query("insert into integrations.call_recordings(tenant_id, call_id, content_type, ciphertext) values ($1, $2, 'audio/mpeg', '\\x00')", [t, call1]);
    await q.query("insert into integrations.agent_credentials(tenant_id, user_id, provider_key, credential_id, sip_username) values ($1, $2, 'Telnyx', $3, $4)", [t, rep1, "cred-" + tag, "sip" + tag]);
  });
});

const as = (userId: string, role: "owner" | "sales") => ({ tenantId: t, userId, role });

describe("a salesperson's work is kept from colleagues by the database (ASVS 4.1.3, 4.2.1)", () => {
  const OWN = [
    ["sales.leads", "id = $1"], ["sales.activities", "lead_id = $1"], ["ai.suggestions", "lead_id = $1"],
    ["integrations.calls", "lead_id = $1"],
  ] as const;

  it.each(OWN)("another rep sees nothing of a colleague's lead in %s", async (table, where) => {
    expect((await withTenant(as(rep2, "sales"), (q) => q.query(`select 1 from ${table} where ${where}`, [lead1]))).rowCount).toBe(0);
    expect((await withTenant(as(rep1, "sales"), (q) => q.query(`select 1 from ${table} where ${where}`, [lead1]))).rowCount).toBe(1);
    expect((await withTenant(as(owner, "owner"), (q) => q.query(`select 1 from ${table} where ${where}`, [lead1]))).rowCount).toBe(1);
  });

  it("another rep can't read a colleague's call recording or phone login", async () => {
    expect((await withTenant(as(rep2, "sales"), (q) => q.query("select 1 from integrations.call_recordings where call_id = $1", [call1]))).rowCount).toBe(0);
    expect((await withTenant(as(rep2, "sales"), (q) => q.query("select 1 from integrations.agent_credentials where user_id = $1", [rep1]))).rowCount).toBe(0);
    expect((await withTenant(as(rep1, "sales"), (q) => q.query("select 1 from integrations.call_recordings where call_id = $1", [call1]))).rowCount).toBe(1);
  });

  it("another rep can't change, take or log against a colleague's lead", async () => {
    const upd = await withTenant(as(rep2, "sales"), (q) => q.query("update sales.leads set stage = 'lost' where id = $1", [lead1]));
    expect(upd.rowCount).toBe(0);
    await expect(withTenant(as(rep2, "sales"), (q) => q.query("insert into sales.activities(tenant_id, lead_id, user_id, kind) values ($1, $2, $3, 'note')", [t, lead1, rep2])))
      .rejects.toThrow(/row-level security/);
    // Refused by the lead-owner trigger (0073) before row-level security gets to it; either refusal is fine.
    await expect(withTenant(as(rep1, "sales"), (q) => q.query("update sales.leads set owner_id = $2 where id = $1", [lead1, rep2])))
      .rejects.toThrow(/row-level security|Only the owner can move a lead/);
  });

  it("a rep can't create a lead in a colleague's name", async () => {
    const co = (await withTenant(as(owner, "owner"), (q) => q.query<{ company_id: string }>("select company_id from sales.contacts where id = $1", [contact2]))).rows[0].company_id;
    await expect(withTenant(as(rep2, "sales"), (q) => q.query("insert into sales.leads(tenant_id, contact_id, company_id, owner_id) values ($1, $2, $3, $4)", [t, contact2, co, rep1])))
      .rejects.toThrow(/row-level security/);
  });

  it("'already a lead' is still answered without showing a colleague's lead", async () => {
    const r = await withTenant(as(rep2, "sales"), (q) => q.query<{ x: boolean }>("select sales.contact_has_lead(id) x from sales.contacts where tenant_id = $1", [t]));
    expect(r.rows.map((x) => x.x).sort()).toEqual([false, true]);
  });

  it("system work (webhooks, the scheduler) still reaches every lead", async () => {
    expect((await withSystem(t, (q) => q.query("select 1 from sales.leads where id = $1", [lead1]))).rowCount).toBe(1);
  });
});

describe("a business can't change its own status or plan terms in the database", () => {
  it("an owner can still edit the profile", async () => {
    await withTenant(as(owner, "owner"), (q) => q.query("update identity.tenants set website = 'https://example.test' where id = $1", [t]));
  });

  it.each([["status", "'active'::text"], ["suspended_at", "now()"], ["delete_after", "now()"], ["products", "'{\"ideas\":true,\"sales\":true}'::jsonb"], ["slug", "'stolen'"]])(
    "an owner can't change %s", async (col, val) => {
      const cur = col === "status" ? "status = case when status = 'active' then 'suspended' else 'active' end" : `${col} = ${val}`;
      await expect(withTenant(as(owner, "owner"), (q) => q.query(`update identity.tenants set ${cur} where id = $1`, [t]))).rejects.toThrow(/Only ProveAndLaunch|permission/);
    });

  it("an owner can't give the business free seats, only a real plan with its own seats", async () => {
    await expect(withTenant(as(owner, "owner"), (q) => q.query("update identity.tenants set seats = 9999 where id = $1", [t]))).rejects.toThrow(/plan isn't available/);
    const growth = (await withTenant(as(owner, "owner"), (q) => q.query<{ id: string; seats_included: number }>("select id, seats_included from admin.plans where key = 'growth' limit 1"))).rows[0];
    await withTenant(as(owner, "owner"), (q) => q.query("update identity.tenants set plan_id = $2, plan_key = 'growth', seats = $3 where id = $1", [t, growth.id, growth.seats_included]));
  });

  it("a salesperson can't change the business at all", async () => {
    await expect(withTenant(as(rep1, "sales"), (q) => q.query("update identity.tenants set name = 'Mine now' where id = $1", [t]))).rejects.toThrow(/Only an owner/);
  });

  it("the super admin still can", async () => {
    await withPlatform(PLATFORM_ACTOR, (q) => q.query("update identity.tenants set status = 'active', suspended_at = null where id = $1", [t]));
  });
});

describe("RLS coverage for every table, including ones added later", () => {
  it("every table with a tenant_id has a policy that pins rows to the current business or the platform", async () => {
    const c = new Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
    await c.connect();
    try {
      const r = await c.query<{ t: string; quals: string | null }>(`
        select n.nspname || '.' || c.relname t,
          string_agg(coalesce(pg_get_expr(p.polqual, p.polrelid), '') || ' ' || coalesce(pg_get_expr(p.polwithcheck, p.polrelid), ''), ' | ') quals
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        join pg_attribute a on a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped
        left join pg_policy p on p.polrelid = c.oid
        where c.relkind = 'r' and n.nspname in ('identity','platform','admin','billing','integrations','business','sales','ai','privacy')
        group by 1`);
      expect(r.rowCount).toBeGreaterThan(50);
      // No policy at all is fine when the app role has no grant (deny-all, reached only through security-definer functions).
      const ungranted = new Set((await c.query<{ t: string }>(`select table_schema || '.' || table_name t from information_schema.tables
        where table_type = 'BASE TABLE' and not has_table_privilege('proveandlaunch_app', table_schema || '.' || table_name, 'select')`)).rows.map((x) => x.t));
      const bad = r.rows.filter((x) => !ungranted.has(x.t) && !/current_tenant\(\)|is_platform\(\)/.test(x.quals ?? "")).map((x) => x.t);
      expect(bad).toEqual([]);
      const open = r.rows.filter((x) => /\btrue\b/.test(x.quals ?? "")).map((x) => x.t);
      expect(open).toEqual([]);
    } finally {
      await c.end();
    }
  });
});
