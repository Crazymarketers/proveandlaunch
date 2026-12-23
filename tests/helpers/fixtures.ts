import { randomUUID } from "node:crypto";
import { withPlatform } from "@/shared/db/tenant";

/**
 * Seeds test data as the system user that runs scheduled work. Platform staff (a person) can't write a business's
 * content and can read it only during an open support session (migration 0053), so seeding as staff would fail.
 */
export const PLATFORM_ACTOR = { userId: "00000000-0000-0000-0000-000000000000" };
/** A platform staff member (a person), for tests that check what staff can and can't see. */
export const STAFF_ACTOR = { userId: "00000000-0000-0000-0000-000000000001" };

export async function makeTenant(name = "Tenant " + randomUUID().slice(0, 6)) {
  return withPlatform(PLATFORM_ACTOR, async (q) => {
    const r = await q.query<{ id: string }>(
      "insert into identity.tenants(name, slug) values ($1, $2) returning id",
      [name, name.toLowerCase().replace(/[^a-z0-9]+/g, "-") + "-" + randomUUID().slice(0, 6)],
    );
    return r.rows[0].id;
  });
}

export async function makeUser(tenantId: string | null, role: import("@/platform/identity/permissions").Role, email?: string) {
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
  const seedMessaging: [string, string, string][] = [];
  const a = await makeTenant("Alpha Dental");
  const b = await makeTenant("Bravo Freight");
  const ownerA = await makeUser(a, "owner");
  const ownerB = await makeUser(b, "owner");
  const repOf = { [a]: await makeUser(a, "sales"), [b]: await makeUser(b, "sales") };
  await withPlatform(PLATFORM_ACTOR, async (q) => {
    for (const [t, u] of [[a, ownerA], [b, ownerB]]) {
      await q.query(
        "insert into identity.sessions(tenant_id, user_id, token_hash, expires_at) values ($1,$2,$3, now() + interval '1 hour')",
        [t, u, randomUUID()],
      );
      await q.query(
        "insert into identity.invitations(tenant_id, email, role, token_hash, invited_by, expires_at) values ($1,$2,'sales',$3,$4, now() + interval '7 days')",
        [t, `invite-${randomUUID().slice(0, 6)}@example.test`, randomUUID(), u],
      );
      await q.query("insert into platform.audit_log(tenant_id, actor_user_id, actor_role, action) values ($1,$2,'owner','test.seeded')", [t, u]);
      await q.query("insert into billing.credit_ledger(tenant_id, delta, reason, actor_user_id) values ($1, 100, 'seed', $2)", [t, u]);
      await q.query("insert into integrations.routing(tenant_id) values ($1)", [t]);
      await q.query("insert into admin.support_access(tenant_id, requested_by, reason, scope) values ($1,$2,'test','activity')", [t, PLATFORM_ACTOR.userId]);
      const tag = randomUUID().slice(0, 8);
      await q.query("insert into business.settings(tenant_id) values ($1)", [t]);
      await q.query("insert into voice.limits(tenant_id) values ($1)", [t]);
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
      await q.query("insert into ai.suggestions(tenant_id, lead_id, user_id, kind, content, engine) values ($1, $2, $3, 'brief', '{}', 'demo')", [t, ld, u]);
      await q.query("insert into sales.suppressions(tenant_id, value) values ($1, $2)", [t, `no-${tag}@example.test`]);
      await q.query("insert into sales.setup(tenant_id) values ($1)", [t]);
      const ss = (await q.query<{ id: string }>("insert into sales.saved_searches(tenant_id, name, filters, created_by) values ($1, 'Test search', '{\"industry\":\"Software\"}', $2) returning id", [t, u])).rows[0].id;
      await q.query("insert into sales.saved_search_matches(tenant_id, search_id, company_id) values ($1, $2, $3)", [t, ss, co]);
      await q.query("insert into sales.notifications(tenant_id, user_id, kind, search_id, count, title) values ($1, $2, 'signal_matches', $3, 1, 'Test')", [t, u, ss]);
      await q.query("insert into sales.transfers(tenant_id, from_user, to_user, reason, created_by) values ($1, $2, $3, 'resigned', $2)", [t, u, repOf[t]]);
      await q.query("insert into integrations.outreach_enrolments(tenant_id, lead_id, provider_key, external_id, sequence_id, subject_hash, created_by) values ($1, $2, 'saleshandy', $3, 'seq-1', $4, $5)",
        [t, ld, "sh-" + tag, tag.padEnd(64, "0"), u]);
      await q.query("insert into integrations.outreach_platform_access(tenant_id, provider_key, enabled_by) values ($1, 'saleshandy', $2)", [t, u]);
      await q.query("insert into sales.event_receipts(tenant_id, event_id, consumer) values ($1, $2, 'test')", [t, Math.floor(Math.random() * 1e9)]);
      await q.query("insert into integrations.telephony_accounts(tenant_id, provider_key) values ($1, 'Telnyx')", [t]);
      const num = (await q.query<{ id: string }>("insert into integrations.phone_numbers(tenant_id, provider_key, e164, status, monthly_credits, ordered_by) values ($1, 'Telnyx', $2, 'active', 20, $3) returning id",
        [t, "+1512" + String(Math.floor(Math.random() * 9e6) + 1e6), u])).rows[0].id;
      await q.query("insert into integrations.agent_credentials(tenant_id, user_id, provider_key, credential_id, sip_username) values ($1, $2, 'Telnyx', $3, $4)", [t, u, "cred-" + tag, "gencred" + tag]);
      const call = (await q.query<{ id: string }>("insert into integrations.calls(tenant_id, lead_id, user_id, provider_key, external_id, number_id) values ($1, $2, $3, 'Telnyx', $4, $5) returning id", [t, ld, u, "leg-" + tag, num])).rows[0].id;
      await q.query("insert into integrations.call_recordings(tenant_id, call_id, content_type, ciphertext) values ($1, $2, 'audio/mpeg', '\\x00')", [t, call]);
      await q.query("insert into integrations.texts(tenant_id, lead_id, provider_key, direction, peer_hash, peer_masked, body_ct) values ($1, $2, 'Telnyx', 'outbound', $3, '•••0111', 'x')", [t, ld, tag.padEnd(64, "0")]);
      await q.query("insert into integrations.texting_registrations(tenant_id, details_ct, updated_by) values ($1, 'x', $2)", [t, u]);
      const rx = (await q.query<{ id: string }>("insert into research.experiments(tenant_id, created_by, model_type, brief, audience) values ($1, $2, 'buyer_panel', 'A test brief that is long enough', '{}') returning id", [t, u])).rows[0].id;
      await q.query("insert into research.jobs(tenant_id, experiment_id, operation, status) values ($1, $2, 'start', 'done')", [t, rx]);
      const gl = (await q.query<{ id: string }>("insert into research.outcome_goals(tenant_id, experiment_id, created_by, target, max_rounds) values ($1, $2, $3, '{}', 3) returning id", [t, rx, u])).rows[0].id;
      const rd = (await q.query<{ id: string }>("insert into research.outcome_rounds(tenant_id, goal_id, round) values ($1, $2, 0) returning id", [t, gl])).rows[0].id;
      await q.query("insert into research.outcome_variants(tenant_id, goal_id, round_id, experiment_id) values ($1, $2, $3, $4)", [t, gl, rd, rx]);
      await q.query("insert into research.persona_chats(tenant_id, experiment_id, asked_by, question) values ($1, $2, $3, 'Why?')", [t, rx, u]);
      await q.query("insert into research.prepare_log(tenant_id, experiment_id, step, text) values ($1, $2, 'start', 'Starting to build your focus group')", [t, rx]);
      await q.query("insert into research.discussion_items(tenant_id, experiment_id, place, url, text, stance) values ($1, $2, 'forum', 'https://example.com/t/1', 'Setup took an afternoon', 'praise')", [t, rx]);
      await q.query("insert into research.reruns(tenant_id, base_id, rank, change, group_choice, forecast, requested_by) values ($1, $2, 1, 'Lower the first-month price', 'same', '{}', $3)", [t, rx, u]);
      await q.query("insert into disclaimer.acceptances(tenant_id, user_id, version, text_sha256) values ($1, $2, 1, $3)", [t, u, "0".repeat(64)]);
      await q.query("insert into sales.playbooks(tenant_id, experiment_id, list_id, title) values ($1, $2, $3, 'Test playbook')", [t, rx, li]);
      await q.query("insert into ads.campaign_drafts(tenant_id, experiment_id, option_label, headline, body, created_by) values ($1, $2, 'A', 'H', 'B', $3)", [t, rx, u]);
      await q.query("insert into ads.receipts(tenant_id, event_id) values ($1, $2)", [t, Math.floor(Math.random() * 1e9)]);
      await q.query("insert into learning.experiments(tenant_id, experiment_id, model_type) values ($1, $2, 'buyer_panel')", [t, rx]);
      await q.query("insert into learning.signals(tenant_id, event_id, experiment_id, lead_id, kind, at) values ($1, $2, $3, $4, 'call_made', now())", [t, Math.floor(Math.random() * 1e9), rx, ld]);
      await q.query("insert into learning.phrases(tenant_id, event_id, experiment_id, lead_id, outcome, category, phrase, at) values ($1, $2, $3, $4, 'not_now', 'timing', 'later', now())", [t, Math.floor(Math.random() * 1e9), rx, ld]);
      await q.query("insert into learning.ad_campaigns(tenant_id, campaign_id, experiment_id, option_label) values ($1, $2, $3, 'A')", [t, randomUUID(), rx]);
      await q.query("insert into learning.ad_results(tenant_id, event_id, campaign_id, experiment_id, impressions, clicks, conversions, period_end) values ($1, $2, $3, $4, 1, 0, 0, now())", [t, Math.floor(Math.random() * 1e9), randomUUID(), rx]);
      await q.query("insert into learning.accuracy(tenant_id, experiment_id, model_type, dimension, label) values ($1, $2, 'buyer_panel', 'top_objection', 'waiting')", [t, rx]);
      await q.query("insert into learning.changes(tenant_id, model_type, text) values ($1, 'buyer_panel', 'Test change')", [t]);
      await q.query("insert into learning.grounding_state(tenant_id, model_type) values ($1, 'buyer_panel')", [t]);
      await q.query("insert into learning.ai_decisions(tenant_id, event_id, source, purpose, decision, at) values ($1, $2, 'assistant', 'follow_up', 'approved', now())", [t, Math.floor(Math.random() * 1e9)]);
      await q.query("insert into learning.manual_signals(tenant_id, experiment_id, dimension, actual, observation, observed_at, recorded_by) values ($1, $2, 'price_accepted', '$79', 'Test observation', current_date, $3)", [t, rx, u]);
      await q.query("insert into privacy.deletion_requests(tenant_id, hashes, masked, channel, created_by) values ($1, array[$2], 'te•••@example.test', 'business', $3)", [t, tag.padEnd(64, "0"), u]);
      const ap = (await q.query<{ id: string }>("insert into marketing.approvals(tenant_id, kind, title, submitted_by) values ($1, 'ad_copy', 'Test copy', $2) returning id", [t, u])).rows[0].id;
      await q.query("insert into marketing.approval_events(tenant_id, approval_id, actor_user_id, action) values ($1, $2, $3, 'submitted')", [t, ap, u]);
      await q.query("insert into marketing.budgets(tenant_id, monthly_credits, updated_by) values ($1, 500, $2)", [t, u]);
      await q.query("insert into marketing.spend(tenant_id, credits, actor_user_id) values ($1, 5, $2)", [t, u]);
      await q.query("insert into marketing.notifications(tenant_id, user_id, kind, approval_id) values ($1, $2, 'approval_waiting', $3)", [t, u, ap]);
      await q.query("insert into messaging.sender_ids(tenant_id, sender, country) values ($1, 'TestCo', 'NG')", [t]);
      // SMS sign-ins, API keys, messages, texts and the charge carry are written only by definer functions (the app
      // has no insert, migrations 0085 and 0106), so the seed writes them as the owner below.
      seedMessaging.push([t, u, tag]);
    }
    await q.query("insert into admin.security_alerts(tenant_id, kind, severity, summary) values ($1,'unusual_login','high','test')", [a]);
    await q.query("insert into privacy.opt_outs(kind, hash, masked, source) values ('email', $1, 'te•••@example.test', 'console')", [randomUUID().replace(/-/g, "").padEnd(64, "0")]);
    await q.query("insert into integrations.providers(key, display_name, category) values ($1,'Test provider','contacts')", ["p-" + randomUUID().slice(0, 6)]);
    await q.query("insert into platform.event_cursors(consumer) values ($1) on conflict do nothing", ["test-" + randomUUID().slice(0, 6)]);
    await q.query("insert into integrations.national_dnc(hash, area_code) values ($1, '512') on conflict do nothing", [randomUUID().replace(/-/g, "").padEnd(64, "0")]);
    await q.query("insert into integrations.dnc_imports(area_codes, added, source, imported_by) values ('{512}', 1, 'test', $1)", [PLATFORM_ACTOR.userId]);
  });
  for (const [t, owner, tag] of seedMessaging) {
    // SMS gateway (migrations 0085, 0106): a person's sign-in, and an old business key (revoked, as 0106 left them).
    const [{ id: login }] = await asOwner<{ id: string }>("insert into messaging.smpp_logins(tenant_id, user_id, system_id, password_hash) values ($1, $2, $3, '$argon2id$v=19$m=19456,t=2,p=1$x$y') returning id",
      [t, owner, "pl" + tag.replace(/[^a-z0-9]/g, "").slice(0, 8)]);
    await asOwner("insert into messaging.api_keys(tenant_id, prefix, secret_hash, label, status, revoked_at) values ($1, $2, $3, 'Test key', 'revoked', now())",
      [t, tag.replace(/[^a-z0-9]/g, "0").padEnd(10, "0").slice(0, 10), "0".repeat(64)]);
    const [m] = await asOwner<{ id: string }>(`insert into messaging.messages(tenant_id, ref, door, login_id, sender, msisdn, country, network, class, parts, encoding, price_ucr, expires_at)
      values ($1, substr(md5(random()::text), 1, 16), 'smpp', $2, 'TestCo', 2348031234567, 'NG', 'mtn', 'transactional', 1, 'gsm7', 1000, now() + interval '1 day') returning id`, [t, login]);
    await asOwner("insert into messaging.message_texts(message_id, tenant_id, text_enc) values ($1, $2, 'v1.x.y.z')", [m.id, t]);
    await asOwner("insert into messaging.charge_carry(tenant_id, ucr) values ($1, 5)", [t]);
    const [c] = await asOwner<{ id: string }>(`insert into messaging.campaigns(tenant_id, name, sender, class, text_enc, parts, encoding, retry)
      values ($1, 'Retry', 'TestCo', 'transactional', 'v1.x.y.z', 1, 'gsm7', true) returning id`, [t]);
    await asOwner("insert into messaging.message_retries(message_id, tenant_id, campaign_id) values ($1, $2, $3)", [m.id, t, c.id]);
    // An SMS allowance for one staff member (migration 0091), so the isolation test covers it.
    const [u] = await asOwner<{ id: string }>(`insert into identity.users(tenant_id, email, name, role, password_hash, status)
      values ($1, $2, 'Allowance holder', 'sales', 'x', 'active') returning id::text`, [t, `allow-${randomUUID().slice(0, 8)}@example.test`]);
    await asOwner("insert into messaging.sms_allowances(tenant_id, user_id, kind, set_by) values ($1, $2, 'unlimited', $2)", [t, u.id]);
    // An address book group with one number (migration 0095), so the isolation test covers both tables.
    const [g] = await asOwner<{ id: string }>("insert into messaging.contact_groups(tenant_id, name, consent_source) values ($1, 'Book', 'test fixture') returning id::text", [t]);
    await asOwner("insert into messaging.contacts(group_id, tenant_id, msisdn, network) values ($1, $2, 2348031234567, 'mtn')", [g.id, t]);
    // A paid top-up that used a promo, and a referral code (migration 0096), so the isolation test covers the wallet.
    const ref = `pl_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
    const [tp] = await asOwner<{ id: string }>(`insert into billing.topups(tenant_id, gateway, reference, currency, amount_minor, credits, created_by, status, paid_at)
      values ($1, 'paystack', $2, 'NGN', 100000, 200, $1, 'paid', now()) returning id::text`, [t, ref]);
    const [pr] = await asOwner<{ id: string }>("insert into billing.promo_codes(code, label, kind, value, currency, created_by) values ($1, 'fixture', 'credits', 5, 'NGN', $2) returning id::text",
      [`FX-${randomUUID().slice(0, 8).toUpperCase()}`, t]);
    await asOwner("insert into billing.promo_uses(promo_id, tenant_id, topup_id, credits) values ($1, $2, $3, 5)", [pr.id, t, tp.id]);
    await asOwner("insert into billing.referral_codes(tenant_id, code) values ($1, $2)", [t, randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase()]);
    // A reseller row and one month's fee (migration 0097), so the isolation test covers both.
    await asOwner("insert into billing.resellers(tenant_id, display_name, code, created_by) values ($1, 'Fixture reseller', $2, $1)", [t, randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase()]);
    await asOwner("insert into billing.reseller_fees(tenant_id, month, used_credits, fee_credits) values ($1, '2026-11-01', 0, 0)", [t]);
    // An ID check request with one paper, a level in force and SMS feature switches (migration 0098).
    await asOwner("insert into identity.kyc_levels(level, name) values (1, 'Fixture level') on conflict do nothing");
    const [kr] = await asOwner<{ id: string }>("insert into identity.kyc_requests(tenant_id, level, submitted_by) values ($1, 1, $1) returning id::text", [t]);
    await asOwner("insert into identity.kyc_documents(tenant_id, request_id, kind, file_name, mime, bytes, ciphertext) values ($1, $2, 'id_card', 'id.pdf', 'application/pdf', 1, '\\x00')", [t, kr.id]);
    await asOwner("insert into identity.kyc_status(tenant_id, level, decided_by) values ($1, 0, $1)", [t]);
    await asOwner("insert into messaging.business_features(tenant_id, off, updated_by) values ($1, '{}', $1)", [t]);
    // Part switches (migration 0125): one line per business in each table.
    await asOwner("insert into identity.business_parts(tenant_id, updated_by) values ($1, $1)", [t]);
    await asOwner("insert into identity.customer_parts(tenant_id, updated_by) values ($1, $1)", [t]);
    // A notice everyone in the business sees, one person's read mark, and the owner's alert levels (migration 0099).
    const [nt] = await asOwner<{ id: string }>("insert into messaging.notices(tenant_id, audience, kind, text) values ($1, 'everyone', 'campaign_paused', 'Fixture notice') returning id::text", [t]);
    await asOwner("insert into messaging.notice_reads(notice_id, tenant_id, user_id) select $1, $2, id from identity.users where tenant_id = $2", [nt.id, t]);
    await asOwner("insert into messaging.owner_alerts(tenant_id, low_balance_credits) values ($1, 100)", [t]);
    // A support conversation opened by the owner with one message, and the owner's scheduled report (migration 0100).
    const [own] = await asOwner<{ id: string }>("select id::text from identity.users where tenant_id = $1 and role = 'owner' limit 1", [t]);
    const [tk] = await asOwner<{ id: string }>("insert into messaging.support_tickets(tenant_id, opened_by, topic, subject) values ($1, $2, 'other', 'Fixture question') returning id::text", [t, own.id]);
    await asOwner("insert into messaging.support_messages(ticket_id, tenant_id, from_platform, author_id, body) values ($1, $2, false, $3, 'Fixture message')", [tk.id, t, own.id]);
    await asOwner("insert into messaging.report_schedules(tenant_id, user_id, every, hour, format, next_at) values ($1, $2, 'day', 17, 'xlsx', now() + interval '1 day')", [t, own.id]);
    // A saved voice message, a draft voice send to one number (migration 0101).
    const [vc] = await asOwner<{ id: string }>("insert into messaging.voice_clips(tenant_id, name, kind, tts_text, seconds, created_by) values ($1, 'Fixture voice', 'tts', 'Hello from the fixture.', 3, $2) returning id::text", [t, own.id]);
    const [vs] = await asOwner<{ id: string }>("insert into messaging.voice_campaigns(tenant_id, name, clip_id, recipients, created_by) values ($1, 'Fixture send', $2, 1, $3) returning id::text", [t, vc.id, own.id]);
    await asOwner("insert into messaging.voice_calls(campaign_id, tenant_id, msisdn) values ($1, $2, 2348030000001)", [vs.id, t]);
    // A From address, a draft newsletter and one address (migration 0102).
    const [es] = await asOwner<{ id: string }>("insert into messaging.email_senders(tenant_id, from_name, from_email, postal_address, requested_by) values ($1, 'Fixture', 'news@fixture.example', '1 Fixture Road, Lagos', $2) returning id::text", [t, own.id]);
    const [nl] = await asOwner<{ id: string }>("insert into messaging.newsletters(tenant_id, name, sender_id, subject, body, recipients, created_by) values ($1, 'Fixture newsletter', $2, 'Hello', 'Hello there.', 1, $3) returning id::text", [t, es.id, own.id]);
    await asOwner("insert into messaging.newsletter_recipients(newsletter_id, tenant_id, email) values ($1, $2, 'reader@fixture.example')", [nl.id, t]);
    // An airtime purchase (migration 0103), on one shared demo product.
    const [bp] = await asOwner<{ id: string }>("insert into messaging.bill_products(kind, biller, name, min_minor, max_minor) values ('airtime', 'mtn', 'Fixture airtime', 5000, 100000) returning id::text");
    await asOwner("insert into messaging.bill_orders(tenant_id, product_id, kind, biller, account, amount_minor, fee_minor, credits, status, created_by) values ($1, $2, 'airtime', 'mtn', '08030000001', 10000, 0, 20, 'done', $3)", [t, bp.id, own.id]);
    // A USSD menu, one dial and one answer (migration 0104).
    const [um] = await asOwner<{ id: string }>("insert into messaging.ussd_menus(tenant_id, name, source, created_by, updated_by) values ($1, 'Fixture menu', '[start]\nHello', $2, $2) returning id::text", [t, own.id]);
    const [us] = await asOwner<{ id: string }>("insert into messaging.ussd_sessions(tenant_id, menu_id, code, provider, provider_session, msisdn, price_ucr) values ($1, $2, '*1*1#', 'demo', $3, 2348030000001, 1000000) returning id::text", [t, um.id, "fx-" + t]);
    await asOwner("insert into messaging.ussd_answers(session_id, tenant_id, screen, answer) values ($1, $2, 'start', 'Fixture answer')", [us.id, t]);
  }
  return { a, b, ownerA, ownerB };
}

/** The price book every business screen reads: Starter and Growth plans, one credit at 10 cents, a few operations. */
export async function seedPriceBook() {
  await withPlatform(PLATFORM_ACTOR, async (q) => {
    await q.query("insert into admin.price_book(version, unit_price_cents, note, starts) values (1, 10, 'seed', 'now') on conflict do nothing");
    for (const [k, n, fee, seats, cr, s] of [["starter", "Starter", 9900, 15, 1000, 0], ["growth", "Growth", 49900, 75, 6000, 1]] as const)
      await q.query("insert into admin.plans(key, name, price_cents, seats_included, credits_included, version, sort) values ($1,$2,$3,$4,$5,1,$6) on conflict do nothing", [k, n, fee, seats, cr, s]);
    for (const [k, n, c, i] of [["lookup", "Contact lookup", 2, 0], ["verify", "Email or phone check", 1, 1], ["minute", "Call minute", 3, 2], ["sms", "Text message", 2, 3], ["ai", "AI summary or draft", 1, 4], ["phone_lookup", "Phone lookup", 10, 5]] as const)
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

/**
 * Wraps a transaction's connection so a test fails if two queries overlap on it. One connection runs
 * one query at a time; overlapping calls are deprecated in pg and removed in pg@9.
 */
export function oneAtATime<Q extends { query: (...a: never[]) => Promise<unknown> }>(q: Q): Q & { overlaps: number } {
  let busy = false;
  const out = Object.create(q) as Q & { overlaps: number };
  out.overlaps = 0;
  out.query = (async (...a: never[]) => {
    if (busy) out.overlaps++;
    busy = true;
    try { return await q.query(...a); } finally { busy = false; }
  }) as Q["query"];
  return out;
}

/** Records that each person accepted the current AI simulation disclaimer, so research tests can create and run experiments. */
export async function acceptDisclaimer(...people: { userId: string; tenantId: string | null }[]) {
  const { DISCLAIMER } = await import("@/products/prove/disclaimer/text");
  const { fingerprint } = await import("@/products/prove/disclaimer/fingerprint");
  await withPlatform(PLATFORM_ACTOR, async (q) => {
    for (const p of people) await q.query(
      "insert into disclaimer.acceptances(tenant_id, user_id, version, text_sha256) values ($1, $2, $3, $4) on conflict do nothing",
      [p.tenantId, p.userId, DISCLAIMER.version, fingerprint()]);
  });
}
