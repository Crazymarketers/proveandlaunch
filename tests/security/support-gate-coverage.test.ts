import { describe, it, expect, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import { withPlatform, withTenant } from "@/shared/db/tenant";
import { asOwner, makeTenant, makeUser, PLATFORM_ACTOR } from "../helpers/fixtures";

/**
 * Support access must cover every table with business content (security review 2026-12-06, H1; migrations 0053 and 0061).
 *
 * Every table with a tenant_id column either has the restrictive `support_gate` policy (staff read it only during a support
 * session the owner approved, and never write it) or is on the short list below of operational tables the console needs
 * (sign-in, billing, partner usage, queues, audit). A new table that is on neither fails here, so it can't be missed again.
 * Add a table to OPERATIONAL only if it holds no text, files or personal details a business wrote or collected.
 * business.branding (app name, logo, colours, domain) is the business's public look, which staff set up and check from
 * the console; identity.product_requests holds only which product was asked for and by whom.
 */
const OPERATIONAL = new Set([
  "admin.security_alerts", "admin.support_access", "ads.receipts",
  "billing.accounts", "billing.checkout_sessions", "billing.credit_ledger", "billing.invoices", "billing.stripe_events",
  // Wallet (migration 0096): top-ups, promo uses, referral codes and referrals hold amounts and codes, no text or
  // personal details; console credits waiting for a second person are platform-only.
  "billing.topups", "billing.promo_uses", "billing.referral_codes", "billing.referrals", "billing.credit_requests",
  // Resellers (migration 0097): limits, who buys from whom, credit movements and fees. Amounts, codes and the names the
  // businesses go by, no text or personal details; the console needs them to manage resellers.
  "billing.resellers", "billing.reseller_customers", "billing.reseller_transfers", "billing.reseller_fees",
  // Business controls (migration 0098): ID check papers are sent TO the platform for its own review (staff must read
  // them without a support session; every opening is audited), the level in force and the SMS feature switches the
  // super admin sets. Not business content kept for the business.
  "identity.kyc_status", "identity.kyc_requests", "identity.kyc_documents", "messaging.business_features",
  // Part switches (migration 0125): names from the catalogue in the app, and the staff's own note.
  "identity.business_parts", "identity.customer_parts",
  // The owner's alert levels are settings, not business content (0099). Notices carry the support gate (S-286).
  "messaging.owner_alerts",
  // Support conversations are written TO us on purpose, so staff answer them without a support session; scheduled
  // reports are a person's settings (how often, an hour, a file type), no figures (0100).
  "messaging.support_tickets", "messaging.support_messages", "messaging.report_schedules",
  // From addresses are asked of the platform, which must read them to approve them (0102); newsletters carry the gate.
  "messaging.email_senders",
  // Newsletter pauses for spam complaints (0118): counts and the staff's own note, set and lifted by the platform.
  "messaging.email_pauses",
  // Which businesses may buy airtime and bills (0103): a platform switch with the staff's own note, no business content.
  "messaging.bill_businesses",
  // The USSD codes we hold and who each is given to (0104): a platform list, no business content (menus carry the gate).
  "messaging.ussd_codes",
  // Sub-credit USSD charges carried to the next session (0104): a figure only, platform-only.
  "messaging.ussd_carry",
  "business.branding", "business.settings", "disclaimer.acceptances",
  "identity.invitations", "identity.login_attempts", "identity.product_requests", "identity.recovery_codes", "identity.sessions", "identity.users",
  "integrations.agent_credentials", "integrations.calendar_channels", "integrations.calls", "integrations.external_refs", "integrations.jobs",
  "integrations.lookup_ledger", "integrations.mail_events", "integrations.mail_messages", "integrations.mailbox_state",
  "integrations.outreach_enrolments", "integrations.outreach_platform_access", "integrations.outreach_usage", "integrations.phone_numbers",
  "integrations.phone_requests", "integrations.provider_calls", "integrations.query_cache", "integrations.records",
  "integrations.ringcentral_dials", "integrations.ringcentral_lines", "integrations.ringcentral_settings", "integrations.routing",
  "integrations.telephony_accounts", "integrations.tenant_connections", "integrations.texting_registrations", "integrations.user_connections",
  "integrations.webhook_receipts",
  "learning.accuracy", "learning.changes", "learning.experiments", "learning.grounding_state",
  "marketing.budgets", "marketing.notifications", "marketing.spend",
  // SMS gateway set-up the super admin runs from the console (migration 0085): logins and keys (hashes hidden by column
  // grants), sender names, the charge carry, and per-business price and route overrides. Messages and texts are gated.
  "messaging.smpp_logins", "messaging.api_keys", "messaging.webhook_settings", "messaging.campaign_limits", "messaging.money_settlements", "messaging.reply_numbers", "messaging.archived_totals", "messaging.sender_ids", "messaging.charge_carry", "messaging.rate_cards", "messaging.tenant_price_plans", "messaging.transactional_businesses", "messaging.business_countries", "messaging.sender_networks", "messaging.routes",
  // Reseller prices (migration 0121): markups, earnings totals and what was paid; amounts only, no text or personal details.
  "messaging.reseller_prices", "messaging.reseller_earnings", "messaging.reseller_paid",
  // Staff SMS allowances (migration 0091): a credit limit per person, no message, number or text. Staff can't read
  // them anyway (owner_sets policy), so the gate would add nothing.
  "messaging.sms_allowances",
  // Which businesses the super admin checks against the unreachable-number list (migration 0094): a switch and a note,
  // no message, number or text, and platform-only, so no business reads it.
  "messaging.reach_businesses",
  "payments.accounts", "payments.products", "payments.stripe_events",
  "platform.audit_log", "platform.events_outbox", "platform.failed_jobs", "platform.webhook_deliveries",
  "privacy.deletion_requests", "privacy.opt_outs",
  "research.jobs",
  "sales.event_receipts",
  // Voice network (0115): limits and number assignments the super admin sets; no text a business wrote.
  "voice.limits", "voice.numbers",
]);

const staffUser = () => makeUser(null, "super_admin");

describe("support access covers every business content table", () => {
  it("gives every tenant table the support gate, unless it is a listed operational table", async () => {
    const rows = await asOwner<{ t: string; gated: boolean }>(`
      select c.table_schema || '.' || c.table_name t,
             exists (select 1 from pg_policies p where p.schemaname = c.table_schema and p.tablename = c.table_name and p.policyname = 'support_gate') gated
      from information_schema.columns c
      join pg_namespace n on n.nspname = c.table_schema
      join pg_class k on k.relnamespace = n.oid and k.relname = c.table_name and k.relkind in ('r', 'p')
      where c.column_name = 'tenant_id' and c.table_schema not in ('pg_catalog', 'information_schema') and c.table_schema not like 'backup%'`);
    const missing = rows.filter((r) => !r.gated && !OPERATIONAL.has(r.t)).map((r) => r.t).sort();
    expect(missing, "add these to a support_gate migration, or to OPERATIONAL if they hold no business content").toEqual([]);
    // Every gate is restrictive, so it can only take access away.
    const loose = await asOwner<{ t: string }>("select schemaname || '.' || tablename t from pg_policies where policyname = 'support_gate' and permissive <> 'RESTRICTIVE'");
    expect(loose).toEqual([]);
  });

  describe("the tables 0061 added", () => {
    let tA: string, ownerA: string, staff: string;
    const asSystem = <T>(fn: Parameters<typeof withPlatform<T>>[1]) => withPlatform(PLATFORM_ACTOR, fn);
    const staffCount = (sql: string, args: unknown[]) => withPlatform({ userId: staff }, async (q) => (await q.query<{ n: number }>(sql, args)).rows[0].n);

    beforeAll(async () => {
      tA = await makeTenant(`Gate ${randomUUID().slice(0, 6)}`);
      ownerA = await makeUser(tA, "owner");
      staff = await staffUser();
      await asSystem(async (q) => {
        await q.query("insert into identity.user_profiles(tenant_id, user_id, phone, signature) values ($1, $2, '+1 415 555 0100', 'Private signature')", [tA, ownerA]);
        await q.query("insert into research.briefs(tenant_id, created_by, description, status) values ($1, $2, 'A secret product launch', 'draft')", [tA, ownerA]);
        await q.query(`insert into research.media_assets(tenant_id, created_by, kind, mime, bytes, parts, storage, purpose, status, sha256)
          values ($1, $2, 'image', 'image/png', 1000, 1, 'db', 'research', 'ready', $3)`, [tA, ownerA, "b".repeat(64)]);
      });
    });

    it("keeps staff out of profiles, briefs and media without an approved session", async () => {
      expect(await staffCount("select count(*)::int n from identity.user_profiles where tenant_id = $1", [tA])).toBe(0);
      expect(await staffCount("select count(*)::int n from research.briefs where tenant_id = $1", [tA])).toBe(0);
      expect(await staffCount("select count(*)::int n from research.media_assets where tenant_id = $1", [tA])).toBe(0);
    });

    it("never lets staff write them", async () => {
      await expect(withPlatform({ userId: staff }, (q) =>
        q.query("insert into research.briefs(tenant_id, created_by, description, status) values ($1, $2, 'staff wrote this', 'draft')", [tA, ownerA]))).rejects.toThrow();
    });

    it("leaves the business itself and background work unaffected", async () => {
      const own = await withTenant({ tenantId: tA, userId: ownerA, role: "owner" }, async (q) => (await q.query<{ n: number }>("select count(*)::int n from research.briefs")).rows[0].n);
      expect(own).toBe(1);
      const sys = await asSystem(async (q) => (await q.query<{ n: number }>("select count(*)::int n from identity.user_profiles where tenant_id = $1", [tA])).rows[0].n);
      expect(sys).toBe(1);
    });

    it("gives the console media counts through its function, and nothing to a business", async () => {
      const day = 86_400_000;
      const staffSees = await withPlatform({ userId: staff }, async (q) =>
        (await q.query<{ u: { files: { tenant_id: string; ready: number }[] } }>("select research.console_media_usage($1, $2) u", [new Date(Date.now() - day), new Date(Date.now() + day)])).rows[0].u);
      expect(staffSees.files.find((f) => f.tenant_id === tA)?.ready).toBe(1);
      expect(JSON.stringify(staffSees)).not.toContain("secret product");
      const bizSees = await withTenant({ tenantId: tA, userId: ownerA, role: "owner" }, async (q) =>
        (await q.query<{ u: { files: unknown[] } }>("select research.console_media_usage($1, $2) u", [new Date(Date.now() - day), new Date(Date.now() + day)])).rows[0].u);
      expect(bizSees.files).toEqual([]);
    });
  });
});
