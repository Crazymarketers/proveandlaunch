-- Pricing review of 2026-12-05 ("Provider costs and margins"). The super admin approved every recommendation.
--
-- 1. A new price book version (the latest + 1), copied from the live one, with:
--      Enterprise 100,000 → 50,000 included credits (at 100,000 a credit nets 3.86¢ after Stripe, below the cost of a
--      phone lookup, a call summary or a business number); phone lookup 10 → 15 credits (Do Not Call numbers are now
--      charged, because the data source bills us for them); phone number 20 → 30; research run 120 → 150; and real
--      partner costs (the old ones were guesses: a call minute was 12¢, it really costs about 1.4¢).
--    New operations that used to be free to the business but cost us: AI call summary (2), finding companies by buying
--    signal (1 per company), text registration (850 once, 140 a month), and emails sent on the lent sequence account
--    (1 per 10). Businesses already on a plan keep the plan row they bought (tenants point at a plan version), so the
--    Enterprise change applies to new Enterprise businesses and to any the super admin moves.
--    A database without a price book is left alone (0045 gives it one first, and this then adds the new version).
-- 2. Columns and a table the new charges need: sales.companies.signals_charged_at (a company is charged once per 90 days),
--    integrations.texting_registrations charge tracking, integrations.outreach_usage (lent-account email counter).
-- 3. Platform-only tables for the console's provider cost tables and waterfall: admin.provider_costs,
--    admin.waterfall_routes, admin.waterfall_steps. Provider names live only here and are shown only to the super admin.

-- ---------- 1. The new price book version ----------
do $$
declare
  cur int;
  nxt int;
begin
  select max(version) into cur from admin.price_book;
  if cur is null then
    return;
  end if;
  -- Run once: a book that already has the review's operations is left alone.
  if exists (select 1 from admin.operation_prices where version = cur and key = 'ai_summary') then
    return;
  end if;
  nxt := cur + 1;

  insert into admin.price_book(version, unit_price_cents, note, starts)
  select nxt, unit_price_cents, 'Pricing review: Enterprise 50,000 credits, phone lookup 15, number 30, research 150, new charges · starts Today', 'Today'
  from admin.price_book where version = cur;

  insert into admin.operation_prices(version, key, name, description, credits, partner_cost_cents, sort)
  select nxt, o.key, o.name, o.description, o.credits, o.partner_cost_cents, o.sort from admin.operation_prices o where o.version = cur;

  -- Prices (credits) the review changed.
  update admin.operation_prices set credits = 15  where version = nxt and key = 'phone_lookup';
  update admin.operation_prices set credits = 30  where version = nxt and key = 'number';
  update admin.operation_prices set credits = 150 where version = nxt and key = 'research';
  update admin.operation_prices set name = 'AI brief or draft', description = 'Opener, follow-up or lead summary' where version = nxt and key = 'ai';
  update admin.operation_prices set description = 'Find one direct or mobile number (Do Not Call numbers included, marked)' where version = nxt and key = 'phone_lookup';

  -- Real partner costs, in cents, at the conservative end of the waterfall (pricing review 2026-12-05).
  update admin.operation_prices o set partner_cost_cents = c.cost
  from (values ('research', 420), ('lookup', 8.1), ('phone_lookup', 60), ('verify', 3), ('minute', 1.4), ('sms', 0.85),
               ('ai', 3), ('number', 100), ('research_tokens', 0.06)) as c(key, cost)
  where o.version = nxt and o.key = c.key;

  insert into admin.operation_prices(version, key, name, description, credits, partner_cost_cents, sort) values
    (nxt, 'ai_summary',                'AI call summary',              'Summary and next step after a recorded call',       2,   12,  9),
    (nxt, 'signals',                   'Signal search',                'Find companies with signals, per company',          1,  3.8, 10),
    (nxt, 'text_registration',         'Text registration',            'Carrier registration for business texting, once', 850, 6100, 11),
    (nxt, 'text_registration_monthly', 'Text registration, monthly',   'Carrier campaign fee, each month',                140, 1000, 12),
    (nxt, 'sequence_emails',           'Sequence emails (shared account)', 'Emails sent on the platform''s sequence account, per 10', 1, 6.8, 13)
  on conflict (version, key) do nothing;

  -- Plans: a new version of each, Enterprise with 50,000 included credits.
  insert into admin.plans(key, name, price_cents, seats_included, credits_included, version, published_at, sort)
  select p.key, p.name, p.price_cents, p.seats_included,
         case when p.key = 'enterprise' then least(p.credits_included, 50000) else p.credits_included end,
         nxt, now(), p.sort
  from admin.plans p
  where p.version = (select max(version) from admin.plans p2 where p2.key = p.key)
  on conflict (key, version) do nothing;

  insert into platform.audit_log(action, actor_role, reason, metadata)
  values ('pricing.published', 'system', 'Pricing review 2026-12-05, approved by the super admin',
          jsonb_build_object('field', 'Price book', 'before', 'v' || cur, 'after', 'v' || nxt, 'via', 'migration 0052'));
end $$;

-- ---------- 2. What the new charges need ----------

-- A company found by a signal search is charged once, then free for 90 days (the data source bills per company returned).
alter table sales.companies add column if not exists signals_charged_at timestamptz;

-- Text registration: charged once when staff submit it (resubmitting after a rejection is not charged again), then
-- monthly from approval, like a phone number.
alter table integrations.texting_registrations
  add column if not exists charged_credits int,
  add column if not exists monthly_credits int not null default 0,
  add column if not exists next_charge_at timestamptz;
create index if not exists texting_registrations_next_charge on integrations.texting_registrations(next_charge_at) where status = 'approved';

-- Emails sent on the platform's lent sequence account, counted per business and charged in blocks of 10.
create table if not exists integrations.outreach_usage (
  tenant_id uuid not null references identity.tenants(id),
  provider_key text not null,
  emails_unbilled int not null default 0 check (emails_unbilled >= 0),
  emails_total bigint not null default 0,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, provider_key)
);
alter table integrations.outreach_usage enable row level security;
alter table integrations.outreach_usage force row level security;
drop policy if exists tenant_isolation on integrations.outreach_usage;
create policy tenant_isolation on integrations.outreach_usage
  using (app.is_platform() or tenant_id = app.current_tenant())
  with check (app.is_platform() or tenant_id = app.current_tenant());
grant select, insert, update on integrations.outreach_usage to proveandlaunch_app;

-- ---------- 3. Provider costs and the waterfall (super admin only) ----------

-- What each provider charges us for one unit of an item. expected = typical plan price, worst = conservative (monthly
-- billing, overage, the code's cost ceiling). Both in cents.
create table if not exists admin.provider_costs (
  provider_key text not null,
  item text not null,
  label text not null,
  unit text not null,
  expected_cents numeric(10,4) not null check (expected_cents >= 0),
  worst_cents numeric(10,4) not null check (worst_cents >= expected_cents),
  charged_on_miss boolean not null default false,
  source text not null,
  checked date not null,
  sort int not null default 0,
  primary key (provider_key, item)
);

-- A waterfall: one platform operation answered by asking providers in order until one has it.
create table if not exists admin.waterfall_routes (
  route text primary key,
  name text not null,
  op_key text not null,
  success_rate numeric(5,4) not null check (success_rate > 0 and success_rate <= 1),
  sort int not null default 0
);
-- asked = share of lookups that reach this step; charged = share of those where the provider bills us.
create table if not exists admin.waterfall_steps (
  route text not null references admin.waterfall_routes(route) on delete cascade,
  position int not null,
  provider_key text not null,
  item text not null,
  asked numeric(5,4) not null check (asked >= 0 and asked <= 1),
  charged numeric(5,4) not null check (charged >= 0 and charged <= 1),
  primary key (route, position),
  foreign key (provider_key, item) references admin.provider_costs(provider_key, item)
);

do $$
declare t text;
begin
  foreach t in array array['admin.provider_costs','admin.waterfall_routes','admin.waterfall_steps'] loop
    execute format('alter table %s enable row level security', t);
    execute format('alter table %s force row level security', t);
    execute format('drop policy if exists platform_only on %s', t);
    execute format('create policy platform_only on %s using (app.is_platform()) with check (app.is_platform())', t);
  end loop;
end $$;
grant select, insert, update on admin.provider_costs, admin.waterfall_routes, admin.waterfall_steps to proveandlaunch_app;

-- Figures read from each provider's pricing page on 2026-12-05 (see the pricing report in project files).
insert into admin.provider_costs(provider_key, item, label, unit, expected_cents, worst_cents, charged_on_miss, source, checked, sort) values
  ('Apollo',     'email',        'Email reveal',                    'per email',            2.6,   7,     true,  'apollo.io/pricing (1 credit; unverified emails still charged)', '2026-12-05', 0),
  ('Apollo',     'match',        'Person match',                    'per lookup',           2.6,   7,     true,  'apollo.io/pricing (1 credit to match, even with no phone)',      '2026-12-05', 1),
  ('Apollo',     'phone',        'Mobile number reveal',            'per number',           20.8,  56,    false, 'apollo.io/pricing (8 credits)',                                  '2026-12-05', 2),
  ('Apollo',     'company',      'Company search page or details',  'per call',             2.6,   7,     true,  'apollo.io/pricing (1 credit)',                                   '2026-12-05', 3),
  ('Lusha',      'email',        'Email reveal',                    'per email',            8.8,   11.65, false, 'lusha.com/pricing (1 credit, Pro to Premium)',                   '2026-12-05', 10),
  ('Lusha',      'phone',        'Phone reveal',                    'per number',           44,    58.25, false, 'lusha.com/pricing (5 credits)',                                  '2026-12-05', 11),
  ('Treg',       'email',        'Email find',                      'per hit',              1,     2,     false, 'Treg catalog (misses free; hard ceiling TREG_MAX_COST_EMAIL $0.05)',        '2026-12-05', 20),
  ('Treg',       'phone',        'Phone find',                      'per hit',              8,     15,    false, 'Treg catalog (misses free; hard ceiling TREG_MAX_COST_PHONE $0.25)',        '2026-12-05', 21),
  ('Treg',       'company',      'Company details',                 'per call',             1,     10,    true,  'Treg catalog (4 of 33 vendors bill misses)',                     '2026-12-05', 22),
  ('TheirStack', 'company',      'Company in a signal search',      'per company',          2.1,   3.8,   false, 'theirstack.com/pricing (3 credits, $19/1.5k to $225/100k)',      '2026-12-05', 30),
  ('TheirStack', 'job',          'Job posting',                     'per job',              0.7,   1.3,   false, 'theirstack.com/pricing (1 credit)',                              '2026-12-05', 31),
  ('Telnyx',     'minute',       'Outbound minute, recorded and transcribed', 'per minute', 1.2,   1.4,   false, 'telnyx.com/pricing (voice, recording, speech to text)',          '2026-12-05', 40),
  ('Telnyx',     'sms',          'Text part, outbound',             'per part',             0.75,  0.85,  false, 'telnyx.com/pricing ($0.004 + carrier fee)',                      '2026-12-05', 41),
  ('Telnyx',     'sms_in',       'Text part, inbound',              'per part',             0.65,  0.85,  false, 'telnyx.com/pricing',                                             '2026-12-05', 42),
  ('Telnyx',     'number',       'Phone number',                    'per month',            100,   100,   false, 'telnyx.com/pricing ($1 a month)',                                '2026-12-05', 43),
  ('Telnyx',     'registration', 'Text registration (10DLC)',       'once per business',    6100,  11100, false, 'Brand $4.50, vetting $41.50, campaign $15; T-Mobile $50 once',   '2026-12-05', 44),
  ('Telnyx',     'campaign',     'Text campaign fee',               'per month',            1000,  1000,  false, 'Carrier campaign fee about $10 a month',                         '2026-12-05', 45),
  ('Saleshandy', 'email',        'Email sent on the shared account','per 10 emails',        0.9,   6.8,   false, 'saleshandy.com/pricing (Pro 100k to Starter 6k a month)',        '2026-12-05', 50),
  ('Anthropic',  'summary',      'AI call summary (Claude Opus 5.5)','per summary',         5,     12,    false, 'anthropic.com/pricing ($4 in, $20 out per million tokens)',      '2026-12-05', 60),
  ('Anthropic',  'draft',        'AI brief or draft',               'per draft',            2,     3,     false, 'anthropic.com/pricing',                                          '2026-12-05', 61),
  ('OpenAI',     'research',     'Research simulation tokens',      'per 1,000 tokens',     0.02,  0.06,  false, 'openai.com/api/pricing (gpt-4o-mini)',                           '2026-12-05', 70)
on conflict (provider_key, item) do nothing;

insert into admin.waterfall_routes(route, name, op_key, success_rate, sort) values
  ('email',   'Email lookup',  'lookup',       0.89, 0),
  ('phone',   'Phone lookup',  'phone_lookup', 0.79, 1),
  ('signals', 'Signal search', 'signals',      1,    2)
on conflict (route) do nothing;

insert into admin.waterfall_steps(route, position, provider_key, item, asked, charged) values
  ('email',   1, 'Apollo',     'email',   1,    0.8),
  ('email',   2, 'Lusha',      'email',   0.26, 0.5),
  ('email',   3, 'Treg',       'email',   0.14, 0.25),
  ('phone',   1, 'Apollo',     'match',   1,    0.9),
  ('phone',   2, 'Apollo',     'phone',   1,    0.5),
  ('phone',   3, 'Lusha',      'phone',   0.5,  0.4),
  ('phone',   4, 'Treg',       'phone',   0.3,  0.3),
  ('signals', 1, 'TheirStack', 'company', 1,    1)
on conflict (route, position) do nothing;
