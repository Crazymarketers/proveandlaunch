import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { Client } from "pg";

// Migration 0045 gives a never-seeded database (production) a price book, so "Create a business" has plans to pick.
const SQL = readFileSync("shared/db/migrations/0045_default_price_book.sql", "utf8");

async function scratch<T>(fn: (c: Client) => Promise<T>): Promise<T> {
  const c = new Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
  await c.connect();
  try {
    await c.query("begin");
    return await fn(c);
  } finally {
    await c.query("rollback");
    await c.end();
  }
}

describe("0045 default price book", () => {
  it("adds plans, a price book and operation prices to an empty database", async () => {
    await scratch(async (c) => {
      await c.query("delete from admin.operation_prices; update identity.tenants set plan_id = null; delete from admin.plans; delete from admin.price_book");
      await c.query(SQL);
      const plans = (await c.query("select key, seats_included from admin.plans order by sort")).rows;
      expect(plans.map((p) => p.key)).toEqual(["starter", "growth", "scale", "enterprise"]);
      expect((await c.query("select count(*)::int n from admin.price_book")).rows[0].n).toBe(1);
      const ops = (await c.query("select key from admin.operation_prices")).rows.map((r) => r.key);
      expect(ops).toEqual(expect.arrayContaining(["lookup", "phone_lookup", "research_tokens"]));
    });
  });

  it("leaves a database that already has prices alone", async () => {
    await scratch(async (c) => {
      await c.query("insert into admin.price_book(version, unit_price_cents, note, starts) values (777, 12, 'mine', 'now') on conflict do nothing");
      const count = async () => (await c.query("select (select count(*) from admin.plans) + (select count(*) from admin.price_book) + (select count(*) from admin.operation_prices) n")).rows[0].n;
      const before = await count();
      await c.query(SQL);
      expect(await count()).toBe(before);
    });
  });
});
