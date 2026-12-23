import { describe, it, expect, beforeAll } from "vitest";
import { Client } from "pg";
import { withTenant, withPlatform, withAnonymous } from "@/shared/db/tenant";
import { twoTenants, PLATFORM_ACTOR } from "../helpers/fixtures";

const TENANT_TABLES = [
  "identity.users",
  "identity.sessions",
  "identity.invitations",
  "platform.audit_log",
  "billing.credit_ledger",
  "admin.support_access",
  "business.settings",
  "billing.accounts",
  "billing.invoices",
  "billing.checkout_sessions",
  "billing.stripe_events",
  // Wallet (migration 0096).
  "billing.topups",
  "billing.promo_uses",
  "billing.referral_codes",
  // Resellers (migration 0097): a business's own reseller row and its monthly fees. reseller_customers and
  // reseller_transfers are shared by two businesses on purpose (the reseller and its customer both see the row), so
  // products/messaging/tests/messaging/resellers.test.ts checks them instead.
  "billing.resellers",
  "billing.reseller_fees",
  // A reseller's switches for its customers (migration 0125).
  "identity.customer_parts",
  // Business controls (migration 0098): ID check level, requests and papers.
  "identity.kyc_status",
  "identity.kyc_requests",
  "identity.kyc_documents",
  "sales.companies",
  "sales.contacts",
  "sales.suppressions",
  "sales.lists",
  "sales.list_members",
  "sales.leads",
  "sales.activities",
  "sales.setup",
  "sales.transfers",
  "sales.saved_searches",
  "sales.saved_search_matches",
  "sales.notifications",
  "ai.suggestions",
  "privacy.deletion_requests",
  "integrations.outreach_enrolments",
  "integrations.outreach_platform_access",
  "sales.event_receipts",
  "integrations.telephony_accounts",
  "integrations.phone_numbers",
  "integrations.agent_credentials",
  "integrations.calls",
  "integrations.call_recordings",
  "integrations.texts",
  "integrations.texting_registrations",
  "research.experiments",
  "research.jobs",
  "research.outcome_goals",
  "research.outcome_rounds",
  "research.outcome_variants",
  "research.persona_chats",
  "research.prepare_log",
  "research.discussion_items",
  "research.reruns",
  "disclaimer.acceptances",
  "sales.playbooks",
  "ads.campaign_drafts",
  "ads.receipts",
  "learning.experiments",
  "learning.signals",
  "learning.phrases",
  "learning.ad_campaigns",
  "learning.ad_results",
  "learning.ai_decisions",
  "learning.accuracy",
  "learning.changes",
  "learning.grounding_state",
  "learning.manual_signals",
  "marketing.approvals",
  "marketing.approval_events",
  "marketing.budgets",
  "marketing.spend",
  "marketing.notifications",
  // SMS gateway (migration 0085): logins, keys, sender names, messages and their texts, the charge carry.
  "messaging.smpp_logins",
  "messaging.api_keys",
  "messaging.sender_ids",
  "messaging.messages",
  "messaging.message_texts",
  "messaging.message_retries",
  "messaging.charge_carry",
  "messaging.sms_allowances",
  "messaging.contact_groups",
  "messaging.contacts",
  // Notices, read marks and the owner's alert levels (migration 0099).
  "messaging.notices",
  "messaging.notice_reads",
  "messaging.owner_alerts",
  // Support conversations and each person's scheduled reports (migration 0100).
  "messaging.support_tickets",
  "messaging.support_messages",
  // Voice SMS (migration 0101): saved voice messages, sends and their calls.
  "messaging.voice_clips",
  "messaging.voice_campaigns",
  "messaging.voice_calls",
  // Email newsletters (migration 0102): From addresses, newsletters and their addresses.
  "messaging.email_senders",
  "messaging.newsletters",
  "messaging.newsletter_recipients",
  // Airtime and bills purchases (migration 0103).
  "messaging.bill_orders",
  "messaging.report_schedules",
  // USSD menus, dials and what callers typed (migration 0104).
  "messaging.ussd_menus",
  "messaging.ussd_sessions",
  "messaging.ussd_answers",
  // Each business's voice limits (migration 0115): readable by the business, written only by the super admin.
  "voice.limits",
];
const PLATFORM_ONLY = [
  // Wallet settings, promo codes and console credits waiting for a second person (migration 0096).
  "billing.wallet_settings",
  // Wallet settings changes waiting for a second person (migration 0105, S-253): platform rows, no business.
  "billing.wallet_settings_requests",
  // Reseller fee bands (migration 0097).
  "billing.reseller_fee_tiers",
  // Voice SMS prices by calling code (migration 0101): the business reads them through my_voice_prices().
  "messaging.voice_prices",
  // The price per email (migration 0102): the business reads it through my_email_price().
  "messaging.email_settings",
  // Airtime and bills products and limits (migration 0103): businesses read them through my_bill_products() and my_bill_limits().
  "messaging.bill_products",
  "messaging.bill_settings",
  // Businesses the super admin let buy airtime and bills (migration 0103, S-314).
  "messaging.bill_businesses",
  // USSD price and the codes we hold (migration 0104): businesses read theirs through my_ussd_price() and my_ussd_codes().
  "messaging.ussd_settings",
  "messaging.ussd_codes",
  // What a business owes below a whole credit for USSD sessions (migration 0104, S-326).
  "messaging.ussd_carry",
  // Our own test handsets and their test texts (migration 0119): they name partners and our SIMs, so the super admin only.
  "messaging.test_handsets",
  "messaging.probe_settings",
  "messaging.probes",
  "messaging.handset_key_misses",
  // Number lookups (migration 0120): which network each number is on, kept for routing only.
  "messaging.lookup_settings",
  "messaging.number_networks",
  // Staff roles and SMS feature switches (migration 0098; the switches' note is the staff's own, finding S-280).
  "identity.staff_roles",
  "messaging.business_features",
  "identity.business_parts",
  "identity.part_releases",
  // Banners (who else they went to) and the platform's alert levels (migration 0099).
  "messaging.banners",
  "messaging.notice_settings",
  "billing.promo_codes",
  "billing.credit_requests",
  // Platform default routing (migration 0076).
  "integrations.default_routing",
  // Provider prices and the waterfall model (pricing review 2026-12-05): they name providers, so the super admin only.
  "admin.provider_costs",
  "admin.waterfall_routes",
  "admin.waterfall_steps",
  "integrations.providers",
  "integrations.provider_keys",
  "integrations.routing",
  "integrations.provider_calls",
  "admin.security_alerts",
  "admin.incidents",
  "identity.login_attempts",
  "admin.platform_settings",
  "platform.failed_jobs",
  "platform.webhook_deliveries",
  "platform.queues",
  "privacy.opt_outs",
  "platform.event_cursors",
  "integrations.national_dnc",
  "integrations.dnc_imports",
  "integrations.research_model_settings",
  // The platform's own partner sign-ins ("Sign in with <partner>" on the console): tokens, vault-encrypted.
  "integrations.platform_connections",
  // SMS partners, routes, costs and rules (migration 0085): a business never sees a partner, a route or a cost.
  "messaging.partners",
  "messaging.routes",
  "messaging.partner_prices",
  "messaging.rate_cards",
  // Shared price plans and which business is on which (step 10d): prices and margins, super admin only.
  "messaging.price_plans",
  "messaging.tenant_price_plans",
  "messaging.credit_value",
  // Route sender lists and the per-business transactional switch (owner, 13 Dec 2026).
  "messaging.route_senders",
  "messaging.transactional_businesses",
  "messaging.country_replies",
  "messaging.fx_rates",
  "messaging.content_rules",
  "messaging.protected_senders",
  "messaging.dnd_fingerprints",
  "messaging.message_routes",
  "messaging.http_idempotency",
  "messaging.money_checks",
  "messaging.money_settlements",
  "messaging.partner_status",
  "messaging.archive_exports",
  "messaging.archive_export_ids",
  "messaging.partner_health",
  "messaging.demotion_settings",
  "messaging.message_resends",
  "messaging.resend_settings",
  "messaging.failure_alert_settings",
  // Numbers that never receive texts and which businesses are checked against them (migration 0093): super admin only.
  "messaging.number_reach",
  "messaging.reach_settings",
  // Promotion hours and blocked countries (migration 0108): platform rows, no business.
  "messaging.promo_hours", "messaging.country_blocks",
  // Countries open to every business and the traffic spike rule (migration 0114): one platform row.
  "messaging.traffic_guard",
  // Answers to HELP and STOP on or off, and their daily total (migration 0109): one platform row.
  "messaging.auto_reply_settings",
  "messaging.reach_businesses",
  // Our own voice network (migration 0115): carriers, their costs and our routes, so the super admin only.
  "voice.trunks", "voice.rate_decks", "voice.rates", "voice.route_rules", "voice.price_lists", "voice.prices", "voice.fx_rates", "voice.numbers",
];

let f: Awaited<ReturnType<typeof twoTenants>>;

/**
 * Rows a context can see in a table. count(*) rather than select *, because some tables keep secret columns (password
 * and key hashes, partner credentials) out of the app's column grants, and select * on those is refused outright.
 */
async function visible(run: <T>(fn: (q: import("@/shared/db/client").Queryable) => Promise<T>) => Promise<T>, table: string): Promise<number> {
  return run(async (q) => (await q.query<{ n: number }>(`select count(*)::int n from ${table}`)).rows[0].n);
}
const asA = () => ({ tenantId: f.a, userId: f.ownerA, role: "owner" as const });

beforeAll(async () => {
  f = await twoTenants();
});

describe("tenant isolation (row-level security)", () => {
  it.each(TENANT_TABLES)("tenant A sees only its own rows in %s", async (table) => {
    const rows = await withTenant(asA(), (q) => q.query(`select tenant_id from ${table}`));
    expect(rows.rowCount).toBeGreaterThan(0);
    expect(new Set(rows.rows.map((r) => r.tenant_id))).toEqual(new Set([f.a]));
  });

  it("tenant A sees only its own business row", async () => {
    const rows = await withTenant(asA(), (q) => q.query("select id from identity.tenants"));
    expect(rows.rows.map((r) => r.id)).toEqual([f.a]);
  });

  it("tenant A cannot insert a row for tenant B", async () => {
    await expect(
      withTenant(asA(), (q) =>
        q.query("insert into billing.credit_ledger(tenant_id, delta, reason, actor_user_id) values ($1, 999, 'steal', $2)", [f.b, f.ownerA]),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it("tenant A cannot move its own row into tenant B", async () => {
    await expect(
      withTenant(asA(), (q) => q.query("update identity.users set tenant_id = $1 where id = $2", [f.b, f.ownerA])),
    ).rejects.toThrow(/row-level security/);
  });

  it("tenant A updating or deleting tenant B's rows affects nothing", async () => {
    const upd = await withTenant(asA(), (q) => q.query("update identity.users set name = 'hacked' where tenant_id = $1", [f.b]));
    const del = await withTenant(asA(), (q) => q.query("delete from identity.invitations where tenant_id = $1", [f.b]));
    expect(upd.rowCount).toBe(0);
    expect(del.rowCount).toBe(0);
    const still = await withPlatform(PLATFORM_ACTOR, (q) => q.query("select name from identity.users where id = $1", [f.ownerB]));
    expect(still.rows[0].name).not.toBe("hacked");
  });

  it.each(PLATFORM_ONLY)("a business can never read platform-only table %s", async (table) => {
    expect(await visible((fn) => withTenant(asA(), fn), table)).toBe(0);
  });

  it("a business can read research engines and plan limits but never change them", async () => {
    await expect(withTenant(asA(), (q) =>
      q.query("insert into research.plan_limits(plan_key, max_experiments_month, max_ads_per_test) values ('growth', 9999, 20)"))).rejects.toThrow(/row-level security/);
    const upd = await withTenant(asA(), (q) => q.query("update research.engines set enabled = false"));
    expect(upd.rowCount).toBe(0);
    const read = await withTenant(asA(), (q) => q.query("select key from research.engines"));
    expect(read.rowCount).toBeGreaterThan(0);
  });

  it("a business can read the price book but never change it", async () => {
    await expect(withTenant(asA(), (q) =>
      q.query("insert into admin.price_book(version, unit_price_cents, note, starts) values (999, 1, 'x', 'now')"))).rejects.toThrow(/row-level security/);
    const upd = await withTenant(asA(), (q) => q.query("update admin.operation_prices set credits = 0.01"));
    expect(upd.rowCount).toBe(0);
  });

  it("a business can read the public figures cache but never change it", async () => {
    await expect(withTenant(asA(), (q) =>
      q.query("insert into research.public_figures(country_code, indicator, value, year, fetched_at) values ('ZZ', 'X', 1, 2024, now())"))).rejects.toThrow(/row-level security|permission denied/);
    const upd = await withTenant(asA(), (q) => q.query("update research.public_figures set value = 0"));
    expect(upd.rowCount).toBe(0);
  });

  it("the platform context sees every business", async () => {
    const rows = await withPlatform(PLATFORM_ACTOR, (q) => q.query("select distinct tenant_id from billing.credit_ledger"));
    const ids = rows.rows.map((r) => r.tenant_id);
    expect(ids).toEqual(expect.arrayContaining([f.a, f.b]));
  });

  it.each([...TENANT_TABLES, ...PLATFORM_ONLY, "identity.tenants"])("an anonymous context sees nothing in %s", async (table) => {
    expect(await visible(withAnonymous, table)).toBe(0);
  });

  it("a spoofed platform flag without the platform context is ignored", async () => {
    const rows = await withTenant(asA(), async (q) => {
      await q.query("select set_config('app.role', 'super_admin', true)");
      return q.query("select distinct tenant_id from billing.credit_ledger");
    });
    expect(rows.rows.map((r) => r.tenant_id)).toEqual([f.a]);
  });

  it("a forged unsigned platform context is ignored", async () => {
    const forged = Buffer.from(JSON.stringify({ t: null, u: f.ownerA, r: "super_admin" })).toString("base64") + ".deadbeef";
    const rows = await withAnonymous(async (q) => {
      await q.query("select set_config('app.ctx', $1, true)", [forged]);
      return q.query("select * from billing.credit_ledger");
    });
    expect(rows.rowCount).toBe(0);
  });

  it("settings do not leak between transactions on the same pooled connection", async () => {
    await withTenant(asA(), (q) => q.query("select 1"));
    const rows = await withAnonymous((q) => q.query("select * from billing.credit_ledger"));
    expect(rows.rowCount).toBe(0);
  });
});

describe("sign-up and reset secrets", () => {
  it.each(["identity.signups", "identity.password_resets", "privacy.public_hits"])("the app role can't read or write %s directly, in any context", async (table) => {
    await expect(withAnonymous((q) => q.query(`select * from ${table}`))).rejects.toThrow(/permission denied/);
    await expect(withTenant(asA(), (q) => q.query(`select * from ${table}`))).rejects.toThrow(/permission denied/);
    await expect(withPlatform(PLATFORM_ACTOR, (q) => q.query(`select * from ${table}`))).rejects.toThrow(/permission denied/);
  });
});

describe("database roles and RLS coverage", () => {
  it("the app role cannot bypass RLS and owns no tables", async () => {
    const c = new Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
    await c.connect();
    try {
      const r = await c.query("select rolsuper, rolbypassrls from pg_roles where rolname = 'proveandlaunch_app'");
      expect(r.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
      const owned = await c.query(
        "select count(*)::int as n from pg_class c join pg_roles r on r.oid = c.relowner where r.rolname = 'proveandlaunch_app' and c.relkind = 'r'",
      );
      expect(owned.rows[0].n).toBe(0);
    } finally {
      await c.end();
    }
  });

  it("every table in every module schema has RLS enabled and forced", async () => {
    const c = new Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
    await c.connect();
    try {
      const r = await c.query(`
        select n.nspname || '.' || c.relname as t, c.relrowsecurity as on, c.relforcerowsecurity as forced
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where c.relkind = 'r' and n.nspname in ('identity','platform','admin','billing','integrations','business','sales','ai','privacy','research','ads','learning','ops','messaging','voice')`);
      expect(r.rowCount).toBeGreaterThan(10);
      const bad = r.rows.filter((x) => !x.on || !x.forced).map((x) => x.t);
      expect(bad).toEqual([]);
    } finally {
      await c.end();
    }
  });

  it("every tenant-owned table has a tenant_id column", async () => {
    const c = new Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
    await c.connect();
    try {
      const r = await c.query(`
        select table_schema || '.' || table_name as t from information_schema.tables
        where table_schema in ('identity','platform','admin','billing','integrations','business','sales','ai','privacy','research','ads','learning','marketing','messaging') and table_type = 'BASE TABLE'
          and table_schema || '.' || table_name not in ('identity.tenants','admin.plans','admin.incidents','admin.incident_updates','integrations.providers','integrations.provider_keys',
            -- Platform-wide by design; writes are platform-only (checked below in 'platform-only tables').
            'admin.price_book','admin.operation_prices','admin.platform_settings','platform.queues',
            -- Before a business exists, or keyed by user: no grants at all for the app role (checked below).
            'identity.signups','identity.password_resets','privacy.public_hits',
            -- Provider secrets and breaker state: platform-only RLS, invisible to businesses (platform/tests/integrations/apollo.test.ts).
            'integrations.vault_secrets','integrations.provider_state',
            -- Where each event consumer has read up to: platform-only, no tenant data (listed in PLATFORM_ONLY).
            'platform.event_cursors',
            -- The national Do Not Call registry and its import log: platform-wide, fingerprints only (listed in PLATFORM_ONLY).
            'integrations.national_dnc','integrations.dnc_imports',
            -- Research engine switches and plan limits: readable when signed in, written by the platform only (checked above).
            'research.engines','research.plan_limits',
            -- World Bank figures per country (Market research): public data, readable by all, written only by the platform (checked above).
            'research.public_figures',
            -- The research AI model address and names (the key itself is in vault_secrets): platform-only (listed in PLATFORM_ONLY).
            'integrations.research_model_settings',
            -- The platform's own partner sign-ins (tokens vault-encrypted): platform-only (listed in PLATFORM_ONLY).
            'integrations.platform_connections',
            -- What each provider charges us and the waterfall model: platform-only (listed in PLATFORM_ONLY).
            'admin.provider_costs','admin.waterfall_routes','admin.waterfall_steps',
            -- The platform default route (one row): platform-only (listed in PLATFORM_ONLY).
            'integrations.default_routing',
            -- SMS partners, prices, rules and learned DND fingerprints: platform-only (listed in PLATFORM_ONLY). Routes and
            -- rate cards carry an optional tenant_id for one business's override, so they are platform-only too.
            'messaging.partners','messaging.partner_prices','messaging.fx_rates','messaging.content_rules',
            'messaging.protected_senders','messaging.dnd_fingerprints','messaging.message_routes',
            -- HTTP Idempotency-Key answers: reached only by the gateway's functions, keyed by API key.
            'messaging.http_idempotency',
            -- Days the SMS money check ran: counts only, platform-only.
            'messaging.money_checks',
            -- Each partner's connections and hourly delivery figures: platform-only, about partners, not businesses.
            'messaging.partner_status','messaging.partner_health',
            -- Archive exports to R2 (counts, checksum, object name) and the ids each one holds: platform-only.
            'messaging.archive_exports','messaging.archive_export_ids',
            -- The quality bar for demoting partners: one platform row.
            'messaging.demotion_settings',
            -- The first partner of a re-sent message: partner ids, references and costs only.
            'messaging.message_resends',
            -- The re-send switch and hourly limit: one platform row.
            'messaging.resend_settings',
            -- When route failures raise an alert, and the last daily summary day: one platform row.
            'messaging.failure_alert_settings',
            -- Shared price plans: names and notes only; their prices are rate_cards lines.
            'messaging.price_plans',
            -- What one credit is worth, for cost-plus prices: one platform row.
            'messaging.credit_value',
            -- The sender names a 'listed' route may carry: route rows, no business.
            'messaging.route_senders',
            -- Whether a country carries replies, and to what: one platform row per country.
            'messaging.country_replies',
            -- Numbers that never receive texts (no business's data: delivery results only) and the rules that list
            -- them: platform-only (listed in PLATFORM_ONLY).
            'messaging.number_reach','messaging.reach_settings',
            -- Promotion hours and blocked countries (migration 0108): platform rows (listed in PLATFORM_ONLY).
            'messaging.promo_hours','messaging.country_blocks',
            -- Country access and spike rule (migration 0114): one platform row (listed in PLATFORM_ONLY).
            'messaging.traffic_guard',
            -- Auto-reply switch (migration 0109): one platform row (listed in PLATFORM_ONLY).
            'messaging.auto_reply_settings',
            -- Wallet settings and promo codes (migration 0096): platform rows, no business (listed in PLATFORM_ONLY).
            'billing.wallet_settings','billing.promo_codes','billing.wallet_settings_requests',
            -- Reseller fee bands (migration 0097): platform rows (listed in PLATFORM_ONLY).
            'billing.reseller_fee_tiers',
            -- Business controls (migration 0098): sign-out figures (one row) and ID check levels, readable by every
            -- signed-in person; staff roles (listed in PLATFORM_ONLY). None holds a business's data.
            'identity.session_settings','identity.kyc_levels','identity.staff_roles','messaging.banners','messaging.notice_settings',
            -- Which parts are released (migration 0125): platform rows (listed in PLATFORM_ONLY).
            'identity.part_releases',
            -- Voice SMS prices by calling code (migration 0101): platform rows (listed in PLATFORM_ONLY).
            'messaging.voice_prices',
            -- The price per email (migration 0102): one platform row (listed in PLATFORM_ONLY).
            'messaging.email_settings',
            -- Airtime and bills products and limits (migration 0103): platform rows (listed in PLATFORM_ONLY).
            'messaging.bill_products','messaging.bill_settings',
            -- The USSD price per session (migration 0104): one platform row (listed in PLATFORM_ONLY).
            'messaging.ussd_settings',
            -- Our own test handsets and their test texts (0119): platform-only, no business (checked below).
            'messaging.test_handsets','messaging.probe_settings','messaging.probes','messaging.handset_key_misses',
            -- Number lookups (0120): platform-only, keyed by number, no business (checked below).
            'messaging.lookup_settings','messaging.number_networks')
          and not exists (select 1 from information_schema.columns c where c.table_schema = tables.table_schema and c.table_name = tables.table_name and c.column_name = 'tenant_id')`);
      expect(r.rows.map((x) => x.t)).toEqual([]);
    } finally {
      await c.end();
    }
  });
});
