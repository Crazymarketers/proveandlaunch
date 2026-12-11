import { describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { withTenant } from "@/shared/db/tenant";
import { asOwner, makeTenant, makeUser } from "../helpers/fixtures";

/**
 * Row-level security must work out the request context once per query, not once per row (speed sweep 2026-12-07,
 * migration 0066). A bare app.current_tenant() in a policy re-checks the signed context's HMAC for every row; wrapped as
 * "(select app.current_tenant())" Postgres evaluates it once. On 20,000 rows that was ~500 ms against ~4 ms.
 *
 * A later migration that adds a policy the old way fails here. Write `(select app.current_tenant())`, never the bare call.
 * Functions that take a column, such as app.support_open(tenant_id), depend on the row and are allowed.
 */
describe("row-level security evaluates the request context once per query", () => {
  it("has no policy calling an argument-less app.*() function outside a sub-select", async () => {
    const rows = await asOwner<{ p: string }>(`
      select n.nspname || '.' || c.relname || ' / ' || pol.polname p
      from pg_policy pol join pg_class c on c.oid = pol.polrelid join pg_namespace n on n.oid = c.relnamespace
      where coalesce(pg_get_expr(pol.polqual, pol.polrelid), '') || ' ' || coalesce(pg_get_expr(pol.polwithcheck, pol.polrelid), '')
        ~ '(?<!SELECT )\\mapp\\.[a-z_]+\\(\\)'
      order by 1`);
    expect(rows.map((r) => r.p)).toEqual([]);
  });

  it("still isolates businesses after the rewrite", async () => {
    const a = await makeTenant(), b = await makeTenant();
    const ua = await makeUser(a, "owner");
    const ref = `iso-${randomUUID()}`;
    await asOwner("insert into sales.companies(tenant_id, ref, name, industry, source) values ($1, $2, 'B only', '', 'own')", [b, ref]);
    const seen = await withTenant({ tenantId: a, userId: ua, role: "owner" }, async (q) =>
      (await q.query("select 1 from sales.companies where ref = $1", [ref])).rowCount);
    expect(seen).toBe(0);
  });
});
