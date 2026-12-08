import { randomUUID } from "node:crypto";
import type { Role } from "@/modules/identity/permissions";
import { withPlatform } from "@/shared/db/tenant";

export const PLATFORM_ACTOR = { userId: "00000000-0000-0000-0000-000000000001" };

export async function makeTenant(name = "Tenant " + randomUUID().slice(0, 6)) {
  return withPlatform(PLATFORM_ACTOR, async (q) => {
    const r = await q.query<{ id: string }>(
      "insert into identity.tenants(name, slug) values ($1, $2) returning id",
      [name, name.toLowerCase().replace(/[^a-z0-9]+/g, "-") + "-" + randomUUID().slice(0, 6)],
    );
    return r.rows[0].id;
  });
}

export async function makeUser(tenantId: string | null, role: Role, email?: string) {
  return withPlatform(PLATFORM_ACTOR, async (q) => {
    const r = await q.query<{ id: string }>(
      "insert into identity.users(tenant_id, email, name, role, password_hash, status) values ($1, $2, $3, $4, 'x', 'active') returning id",
      [tenantId, email ?? `${role}-${randomUUID().slice(0, 8)}@example.test`, `Test ${role}`, role],
    );
    return r.rows[0].id;
  });
}

/** Two businesses with an owner each, plus a row in every tenant table for each. */
export async function twoTenants() {
  const a = await makeTenant("Alpha Dental");
  const b = await makeTenant("Bravo Freight");
  const ownerA = await makeUser(a, "owner");
  const ownerB = await makeUser(b, "owner");
  const repOf = { [a]: await makeUser(a, "sales_rep"), [b]: await makeUser(b, "sales_rep") };
  await withPlatform(PLATFORM_ACTOR, async (q) => {
    for (const [t, u] of [[a, ownerA], [b, ownerB]]) {
      await q.query(
        "insert into identity.sessions(tenant_id, user_id, token_hash, expires_at) values ($1,$2,$3, now() + interval '1 hour')",
        [t, u, randomUUID()],
      );
      await q.query(
        "insert into identity.invitations(tenant_id, email, role, token_hash, invited_by, expires_at) values ($1,$2,'sales_rep',$3,$4, now() + interval '7 days')",
        [t, `invite-${randomUUID().slice(0, 6)}@example.test`, randomUUID(), u],
      );
      await q.query("insert into platform.audit_log(tenant_id, actor_user_id, actor_role, action) values ($1,$2,'owner','test.seeded')", [t, u]);
      await q.query("insert into billing.credit_ledger(tenant_id, delta, reason, actor_user_id) values ($1, 100, 'seed', $2)", [t, u]);
      await q.query("insert into integrations.routing(tenant_id) values ($1)", [t]);
      await q.query("insert into admin.support_access(tenant_id, requested_by, reason, scope) values ($1,$2,'test','activity')", [t, PLATFORM_ACTOR.userId]);
      const tag = randomUUID().slice(0, 8);
      await q.query("insert into business.settings(tenant_id) values ($1)", [t]);
      await q.query("insert into billing.accounts(tenant_id, stripe_customer_id) values ($1, $2)", [t, "cus_" + tag]);
      await q.query("insert into billing.invoices(id, tenant_id, amount_cents, status, issued_at) values ($1, $2, 9900, 'paid', now())", ["in_" + tag, t]);
      await q.query("insert into billing.checkout_sessions(id, tenant_id, kind) values ($1, $2, 'card')", ["cs_" + tag, t]);
      await q.query("insert into billing.stripe_events(id, tenant_id, type) values ($1, $2, 'test')", ["evt_" + tag, t]);
      const co = (await q.query<{ id: string }>("insert into sales.companies(tenant_id, ref, name, industry) values ($1, $2, 'Test Co', 'Software') returning id", [t, "ref-" + tag])).rows[0].id;
      const ct = (await q.query<{ id: string }>("insert into sales.contacts(tenant_id, company_id, ref, name) values ($1, $2, $3, 'Test Person') returning id", [t, co, "p-" + tag])).rows[0].id;
      const li = (await q.query<{ id: string }>("insert into sales.lists(tenant_id, name, created_by) values ($1, 'Test list', $2) returning id", [t, u])).rows[0].id;
      await q.query("insert into sales.list_members(tenant_id, list_id, company_id, contact_id) values ($1, $2, $3, $4)", [t, li, co, ct]);
      const ld = (await q.query<{ id: string }>("insert into sales.leads(tenant_id, contact_id, company_id, owner_id) values ($1, $2, $3, $4) returning id", [t, ct, co, u])).rows[0].id;
      await q.query("insert into sales.activities(tenant_id, lead_id, user_id, kind) values ($1, $2, $3, 'note')", [t, ld, u]);
      await q.query("insert into sales.suppressions(tenant_id, value) values ($1, $2)", [t, `no-${tag}@example.test`]);
      await q.query("insert into sales.setup(tenant_id) values ($1)", [t]);
      await q.query("insert into sales.transfers(tenant_id, from_user, to_user, reason, created_by) values ($1, $2, $3, 'resigned', $2)", [t, u, repOf[t]]);
    }
    await q.query("insert into admin.security_alerts(tenant_id, kind, severity, summary) values ($1,'unusual_login','high','test')", [a]);
    await q.query("insert into integrations.providers(key, display_name, category) values ($1,'Test provider','contacts')", ["p-" + randomUUID().slice(0, 6)]);
  });
  return { a, b, ownerA, ownerB };
}

/** The price book every business screen reads: Starter and Growth plans, one credit at 10 cents, a few operations. */
export async function seedPriceBook() {
  await withPlatform(PLATFORM_ACTOR, async (q) => {
    await q.query("insert into admin.price_book(version, unit_price_cents, note, starts) values (1, 10, 'seed', 'now') on conflict do nothing");
    for (const [k, n, fee, seats, cr, s] of [["starter", "Starter", 9900, 15, 1000, 0], ["growth", "Growth", 49900, 75, 6000, 1]] as const)
      await q.query("insert into admin.plans(key, name, price_cents, seats_included, credits_included, version, sort) values ($1,$2,$3,$4,$5,1,$6) on conflict do nothing", [k, n, fee, seats, cr, s]);
    for (const [k, n, c, i] of [["lookup", "Contact lookup", 2, 0], ["verify", "Email or phone check", 1, 1], ["minute", "Call minute", 3, 2], ["sms", "Text message", 2, 3], ["ai", "AI summary or draft", 1, 4]] as const)
      await q.query("insert into admin.operation_prices(version, key, name, description, credits, partner_cost_cents, sort) values (1,$1,$2,'x',$3,1,$4) on conflict do nothing", [k, n, c, i]);
  });
}

/** For test set-up only: runs SQL as the table owner, past RLS and grants (e.g. to age a sign-up code). */
export async function asOwner<T = Record<string, unknown>>(sql: string, args: unknown[] = []): Promise<T[]> {
  const { Client } = await import("pg");
  const c = new Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
  await c.connect();
  try { return (await c.query(sql, args)).rows as T[]; } finally { await c.end(); }
}
