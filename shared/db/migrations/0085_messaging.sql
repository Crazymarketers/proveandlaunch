-- The SMS gateway's data: schema `messaging`, owned by products/messaging/messaging (design: sms/design/data-model.md).
--
-- Business tables (tenant_id, forced RLS): SMPP logins, HTTP API keys, sender IDs, accepted messages, their encrypted
-- texts and each business's fraction of a credit not yet written to the ledger. Platform tables (platform-only RLS):
-- partners, routes, partner prices, our rate cards, FX rates, content rules, protected sender names, learned DND
-- fingerprints, and which partner carried each message at what cost (so a business never sees partners or costs).
--
-- The gateway (sms/gateway, a separate JVM service) connects as its own role, proveandlaunch_smsgw, which has no grant
-- on any table: it may only execute the messaging.gw_* functions below. Those are security definer and run as the
-- owner, which bypasses RLS, so each one scopes every statement to the business the login or key belongs to itself.
-- A leaked gateway password reaches only what these functions allow, but that is a lot: it can charge any business for
-- messages (gw_accept trusts the login or key id it is given), read queued numbers and encrypted texts, login and key
-- hashes and partner credentials (encrypted). So the role is limited to the gateway's address, a few connections and
-- short statements (scripts/sms-gateway-role.ts), its password is rotated, and SMS spend spikes raise an alert.
--
-- Money (sms/design/money.md): prices are in micro-credits (µcr, 1 credit = 1,000,000 µcr). gw_accept adds a batch's
-- µcr to the business's carry and writes each whole credit to billing.credit_ledger as one usage line (op 'sms'), in the
-- same transaction as the messages, so a message is never saved without its charge or charged without being saved.
--
-- Additive only; safe to apply before the code ships. Apply live only after a fresh backup passes its restore check.

-- SMS alerts (money check, later partner health) are their own kind on the super admin's alert list.
alter table admin.security_alerts drop constraint if exists security_alerts_kind_check;
alter table admin.security_alerts add constraint security_alerts_kind_check
  check (kind in ('unusual_login','mass_export','failed_permission_check','key_leak','brute_force','privacy_deadline','email_delivery','research_failure','app_error','auto_fix','sms'));

-- Undo: drop schema messaging cascade; drop role proveandlaunch_smsgw (as an admin); drop function billing.sms_balance_ucr(uuid), billing.sms_charge(uuid, int, int),
--       billing.sms_charged_credits(uuid); put security_alerts_kind_check back as in 0079 (without 'sms');
--       drop function identity.can_text(uuid);  (messaging.* functions go with the schema)

create schema if not exists messaging;
grant usage on schema messaging to proveandlaunch_app;

-- ---------- Small functions owned by the modules whose tables they read (rule 6: no reading across schemas) ----------

-- identity: whether a business may send texts now (SMS add-on on and the business active). For the gateway's checks.
create or replace function identity.can_text(t uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from identity.tenants where id = t and status = 'active' and coalesce((products->>'sms')::boolean, false))
$$;
revoke all on function identity.can_text(uuid) from public;

-- billing: a business's balance in µcr (ledger credits × 1,000,000). The SMS carry is subtracted by the caller.
-- Takes the business's spend lock first, the same one every product's charge takes (platform/billing/ledger.ts
-- spendableBalance), so an SMS batch and, say, an AI draft can't both spend the last credits (finding S-025).
create or replace function billing.sms_balance_ucr(t uuid) returns bigint
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('billing.spend:' || t::text, 0));
  return (select coalesce(sum(delta), 0)::bigint * 1000000 from billing.credit_ledger where tenant_id = t);
end $$;
revoke all on function billing.sms_balance_ucr(uuid) from public;

-- billing: one SMS usage line (whole credits, op 'sms_gateway', units = parts). Only ever called from messaging.gw_accept.
create or replace function billing.sms_charge(t uuid, credits int, parts int) returns void
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
begin
  if credits <= 0 then return; end if;
  insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id, op, units)
  -- Its own op, sms_gateway (finding S-077): Launch's texts to leads are op 'sms', and the money check must count the
  -- gateway's charges only.
  values (t, -credits, format('SMS message, %s part%s', parts, case when parts = 1 then '' else 's' end), 'usage', null, 'sms_gateway', greatest(parts, 0));
end $$;
revoke all on function billing.sms_charge(uuid, int, int) from public;

-- billing: the whole credits the SMS gateway has charged a business (usage lines with op 'sms_gateway'), for the
-- daily SMS money check. Manual refunds are their own ledger lines, so they don't hide a difference.
create or replace function billing.sms_charged_credits(t uuid) returns bigint
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(-sum(delta), 0)::bigint from billing.credit_ledger where tenant_id = t and kind = 'usage' and op = 'sms_gateway'
$$;
revoke all on function billing.sms_charged_credits(uuid) from public;

-- ---------- Business tables ----------

-- SMPP logins. Made by the super admin for a business; the password is shown once and only its Argon2id hash is kept
-- (same PHC format as identity passwords, verified by the gateway). The app can't read the hash back (column grants).
create table messaging.smpp_logins (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  system_id text not null unique check (system_id ~ '^[a-z0-9]{4,15}$'),   -- SMPP 3.4 system_id: at most 15 characters
  password_hash text not null check (password_hash like '$argon2id$%'),
  label text not null default 'SMPP' check (char_length(label) between 1 and 60),
  allowed_cidrs text[] not null default '{}' check (cardinality(allowed_cidrs) <= 20),  -- empty = refused (gateway rule)
  tps int not null default 10 check (tps between 1 and 1000),
  max_binds int not null default 2 check (max_binds between 1 and 20),
  classes text[] not null default '{transactional,marketing}' check (classes <@ array['otp','transactional','marketing']),
  status text not null default 'active' check (status in ('active','locked','disabled')),
  created_by uuid,
  created_at timestamptz not null default now(),
  password_changed_at timestamptz not null default now(),
  last_bind_at timestamptz
);
create index on messaging.smpp_logins(tenant_id);

-- HTTP API keys: pl_live_<prefix>_<secret>. Only the prefix (to find the row) and SHA-256 of the secret are stored.
create table messaging.api_keys (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  prefix text not null unique check (prefix ~ '^[a-z0-9]{10}$'),
  secret_hash text not null check (secret_hash ~ '^[0-9a-f]{64}$'),
  mode text not null default 'live' check (mode in ('live','test')),
  label text not null check (char_length(label) between 1 and 60),
  allowed_cidrs text[] not null default '{}' check (cardinality(allowed_cidrs) <= 20),  -- empty = any address
  tps int not null default 10 check (tps between 1 and 1000),
  -- Which kinds of message the key may send. Only the platform widens it (finding S-052): DND and promo hours apply
  -- to marketing only, so a key that could send otp or transactional could pass promotions off as either.
  classes text[] not null default '{transactional,marketing}' check (classes <@ array['otp','transactional','marketing']),
  status text not null default 'active' check (status in ('active','revoked')),
  created_by uuid,
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  last_used_at timestamptz
);
create index on messaging.api_keys(tenant_id);

-- Sender names a business may use, per country. Requested by the business, decided by the super admin.
create table messaging.sender_ids (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  sender text not null check (sender ~ '^[A-Za-z0-9 .&-]{1,11}$' or sender ~ '^[0-9]{3,15}$'),
  country text not null check (country ~ '^[A-Z]{2}$'),
  status text not null default 'requested' check (status in ('requested','approved','refused')),
  note text check (char_length(note) <= 300),
  requested_by uuid,
  decided_by uuid,
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  -- Transactional sending (owner, 13 Dec 2026): only a sender name the super admin approved for it after checking its
  -- documents. The business asks (wants_transactional); the super admin records which documents were checked. A
  -- company registration and a letter authorising the sender name are the minimum.
  wants_transactional boolean not null default false,
  transactional boolean not null default false,
  documents text[] not null default '{}'
    check (documents <@ array['company_registration','sender_authorisation','telco_approval','sample_messages','regulator_licence']),
  transactional_by uuid,
  transactional_at timestamptz,
  check (not transactional or (status = 'approved' and documents @> array['company_registration','sender_authorisation'])),
  unique (tenant_id, country, sender)
);

-- A campaign: one text to a list of numbers, released by the gateway's feeder at the business's speed (step 7,
-- sms/design/queuing.md). Classes transactional or marketing only: OTP is not a product we sell (owner, 11 Dec 2026).
-- The text is encrypted like a message's (SMS_TEXT_KEY, additional data "<tenant>:sms:campaign:<id>").
create table messaging.campaigns (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  name text not null check (char_length(name) between 1 and 80),
  sender text not null check (char_length(sender) between 1 and 15),
  class text not null check (class in ('transactional','marketing')),
  text_enc text not null check (char_length(text_enc) <= 12000),
  parts smallint not null check (parts between 1 and 10),
  encoding text not null check (encoding in ('gsm7','ucs2')),
  status text not null default 'draft' check (status in ('draft','running','paused','done','stopped')),
  -- Why it paused or stopped when the gateway did it (no_credit, not_allowed), or null.
  status_reason text check (char_length(status_reason) <= 40),
  -- The business's speed, and the platform's ceiling for this campaign (only the super admin sets it); the lower wins.
  per_minute int not null default 600 check (per_minute between 1 and 60000),
  platform_cap_per_minute int check (platform_cap_per_minute between 1 and 60000),
  start_at timestamptz,
  recipients int not null default 0 check (recipients between 0 and 1000000),
  accepted int not null default 0,
  refused int not null default 0,
  -- Set only by the super admin when releasing a campaign a content or sender rule held for review (finding S-069):
  -- its messages then go out without being held one by one.
  reviewed boolean not null default false,
  created_by uuid,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  -- A retry draft made from failed messages (retryFailedMessages, step 10b). Its text, sender and class can't be
  -- changed, and once sealed (in the same transaction that made it) its numbers can't be changed either, so nobody can
  -- add their own number to read another message's text (finding S-115).
  retry boolean not null default false,
  sealed boolean not null default false,
  -- The opt-out check at send time (finding S-180, owner's decision 14 Dec 2026): the gateway takes only numbers up to
  -- screened_seq, and only while screened_at is under 15 minutes old (S-190), so nothing goes out on an old check
  -- (a scheduled start, the night hold for marketing, a gateway outage). The app's scheduled job, which holds the
  -- fingerprint key, checks the next ten minutes of sending from the first waiting number every tick. opted_out counts
  -- the numbers it left out (also in refused, never charged). Only messaging.screen_campaign writes these.
  screened_seq int not null default 0,
  screened_at timestamptz,
  opted_out int not null default 0,
  -- Lets campaign_recipients tie its tenant_id to the campaign's (finding S-074).
  unique (id, tenant_id)
);
create index on messaging.campaigns(tenant_id, created_at desc);
create index campaigns_running on messaging.campaigns(start_at) where status = 'running';

-- The numbers of a campaign, one row each (about 40 bytes, so a million fit in about 40 MB), in upload order. state:
-- 0 waiting, 1 accepted (now a message), 2 refused (its reason counted on the campaign).
create table messaging.campaign_recipients (
  campaign_id uuid not null,
  seq int not null,
  tenant_id uuid not null references identity.tenants(id),
  msisdn bigint not null check (msisdn between 1000000 and 999999999999999),
  state smallint not null default 0 check (state in (0, 1, 2)),
  -- The message id this number will get: 64 random bits drawn when the number is added (finding S-073), so ids can't
  -- be guessed or counted, yet a number taken again after a restart gets the same id and is refused as a duplicate.
  -- Taken from a random UUID without its fixed version and variant bits; shown as 16 hex digits (messages.ref).
  ref_id bigint not null default (('x' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 12)
                                       || substr(replace(gen_random_uuid()::text, '-', ''), 18, 4))::bit(64)::bigint),
  primary key (campaign_id, seq),
  unique (campaign_id, msisdn),
  -- A number always belongs to its campaign's business: no adding numbers to another business's campaign.
  foreign key (campaign_id, tenant_id) references messaging.campaigns(id, tenant_id)
);
create index campaign_recipients_waiting on messaging.campaign_recipients(campaign_id, seq) where state = 0;
create index on messaging.campaign_recipients(tenant_id);

-- The platform's limits on one business's campaigns (finding S-070, S-071). No row means the defaults in
-- messaging.campaign_limit(); only the super admin writes here, the business can read its own.
create table messaging.campaign_limits (
  tenant_id uuid primary key references identity.tenants(id),
  -- The fastest any of its campaigns may go, whatever speed it picks.
  per_minute int not null default 6000 check (per_minute between 1 and 60000),
  -- Campaigns running or paused at once: a business can't take every slot of the feeder.
  max_running int not null default 5 check (max_running between 0 and 100),
  -- Drafts kept at once, and numbers waiting across all its campaigns, so one business can't fill the database.
  max_drafts int not null default 20 check (max_drafts between 0 and 1000),
  max_waiting int not null default 2000000 check (max_waiting between 0 and 50000000),
  updated_by uuid,
  updated_at timestamptz not null default now()
);

-- One row per accepted message (all its parts). No partner or cost here: that is platform-only (message_routes).
create table messaging.messages (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references identity.tenants(id),
  -- The id the customer sees (SMPP message_id, API id): 64 random bits as hex, so ids can't be guessed or counted.
  ref text not null unique check (ref ~ '^[0-9a-f]{16}$'),
  door text not null check (door in ('smpp','http','web')),
  login_id uuid references messaging.smpp_logins(id),
  api_key_id uuid references messaging.api_keys(id),
  campaign_id uuid references messaging.campaigns(id),
  customer_ref text check (char_length(customer_ref) <= 64),
  -- Where this message's delivery report goes (HTTP API report_url), instead of the business's default webhook. The
  -- gateway checks the address again before every delivery (no private or internal addresses).
  report_url text check (report_url ~ '^https://' and char_length(report_url) <= 500),
  sender text not null check (char_length(sender) between 1 and 15),
  msisdn bigint not null check (msisdn between 1000000 and 999999999999999),   -- E.164 digits, no plus
  country text not null check (country ~ '^[A-Z]{2}$'),
  network text not null check (network ~ '^[a-z0-9_]{1,20}$'),
  class text not null check (class in ('otp','transactional','marketing')),
  parts smallint not null check (parts between 1 and 10),
  encoding text not null check (encoding in ('gsm7','ucs2')),
  status text not null default 'queued' check (status in
    ('held','scheduled','queued','submitting','submitted','delivered','failed','expired','rejected','unknown','cancelled')),
  -- Whether the customer asked for a delivery report (SMPP registered_delivery), so a restart keeps the answer.
  wants_receipt boolean not null default true,
  price_ucr bigint not null check (price_ucr >= 0),
  error_code text check (char_length(error_code) <= 40),
  accepted_at timestamptz not null default now(),
  release_at timestamptz not null default now(),
  expires_at timestamptz not null,
  submitted_at timestamptz,
  done_at timestamptz,
  check (expires_at > accepted_at),
  check ((door = 'smpp') = (login_id is not null)),
  check ((door = 'http') = (api_key_id is not null)),
  check ((door = 'web') = (campaign_id is not null))
);
create index on messaging.messages(campaign_id) where campaign_id is not null;
-- The hourly partner health roll-up reads the last 3 hours by sending time.
create index on messaging.messages(submitted_at) where submitted_at is not null;
create index on messaging.messages(tenant_id, accepted_at desc);
create index on messaging.messages(tenant_id, msisdn);
-- The gateway's restart scan: only unfinished messages, so the index stays small.
create index messages_open on messaging.messages(release_at, id) where status in ('scheduled','queued','submitting');

-- The text, encrypted by the gateway with the business's own key: HKDF of SMS_TEXT_KEY (a key used for SMS texts
-- only, finding S-034; the same AES-256-GCM format as shared/security/crypto.ts encryptForTenant, salt
-- "proveandlaunch-sms-v1", aad "<tenant>:sms:<message ref>"). Deleted after 90 days.
create table messaging.message_texts (
  message_id bigint primary key references messaging.messages(id) on delete cascade,
  tenant_id uuid not null references identity.tenants(id),
  text_enc text not null check (text_enc like 'v1.%' and char_length(text_enc) <= 4000),
  created_at timestamptz not null default now()
);
create index on messaging.message_texts(tenant_id);
create index on messaging.message_texts(created_at);

-- Messages already retried (step 10b), one row each, so the same failed message can't be retried twice and charged
-- twice (finding S-118). Goes with the message when it is archived.
create table messaging.message_retries (
  message_id bigint primary key references messaging.messages(id) on delete cascade,
  tenant_id uuid not null references identity.tenants(id),
  campaign_id uuid not null,
  retried_by uuid,
  retried_at timestamptz not null default now(),
  foreign key (campaign_id, tenant_id) references messaging.campaigns(id, tenant_id) on delete cascade
);
create index on messaging.message_retries(tenant_id);
create index on messaging.message_retries(campaign_id);

-- Micro-credits charged but not yet written to the ledger (always under one credit).
create table messaging.charge_carry (
  tenant_id uuid primary key references identity.tenants(id),
  ucr bigint not null default 0 check (ucr between 0 and 999999),
  updated_at timestamptz not null default now()
);

-- ---------- Platform tables ----------

create table messaging.partners (
  id uuid primary key default gen_random_uuid(),
  name text not null unique check (char_length(name) between 1 and 60),
  kind text not null check (kind in ('smpp','http')),
  host text not null check (char_length(host) between 1 and 253),
  -- No well-known service ports: a partner address is typed by a person, and the gateway must not be pointed at a mail,
  -- web or database port on someone's network (finding S-045).
  port int not null check (port between 1024 and 65535),
  tls boolean not null default false,
  -- A partner reached over a private line or VPN instead of TLS. Only then may its address be private, and only then
  -- may it run without TLS in production; set and audited by the super admin (finding S-044).
  private_link boolean not null default false,
  -- How the ids in its delivery reports relate to the ids it gives on submit: the same, given in decimal and reported
  -- in hex, or the reverse. One rule per partner, so a report never matches another message by guessing (S-042).
  report_id_format text not null default 'same' check (report_id_format in ('same','dec_to_hex','hex_to_dec')),
  system_id text check (char_length(system_id) <= 15),
  credentials_enc text check (credentials_enc like 'v1.%'),   -- SMS_PARTNER_KEY, aad "sms-partner:<id>"; never shown
  -- Whether a password is set, so the app can check it without being able to read the secret itself.
  has_credentials boolean generated always as (credentials_enc is not null) stored,
  binds int not null default 1 check (binds between 1 and 20),
  tps int not null default 10 check (tps between 1 and 5000),
  window_size int not null default 10 check (window_size between 1 and 500),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  status text not null default 'paused' check (status in ('active','paused','demoted')),
  -- When it was last demoted (automatically or by hand); cleared when it is active again. Demotion never touches
  -- updated_at, which the gateway reads as "rebind", so binds stay up while the order changes.
  demoted_at timestamptz,
  -- Demoted by the super admin by hand (a trust or compliance reason, not delivery), so it gets none of the 5% recovery
  -- trickle of marketing messages that an automatically demoted partner gets (finding S-105).
  demoted_by_hand boolean not null default false,
  -- When the super admin last put a demoted partner back: hours before it no longer count towards demoting it again.
  restored_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Ordered partner list per country + network + class; tenant_id set = an override for one business.
create table messaging.routes (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid references identity.tenants(id),
  country text not null check (country ~ '^[A-Z]{2}$'),
  network text not null check (network ~ '^([a-z0-9_]{1,20}|\*)$'),
  class text not null check (class in ('otp','transactional','marketing','*')),
  partner_ids uuid[] not null check (cardinality(partner_ids) between 1 and 10),
  weights int[] check (weights is null or cardinality(weights) = cardinality(partner_ids)),
  -- Cost-plus pricing (owner, 13 Dec 2026): a markup for each partner on the route, in the same order as partner_ids,
  -- as a percent of that partner's buying price plus a fixed µcr amount. Null on both = the route is priced from the
  -- rate cards only. The sell price follows the partner that will carry the message, so when a backup partner takes
  -- over, the price is that partner's buying price plus its own markup (messaging.markup_price). A markup is never
  -- negative, so a cost-plus price is never below the buying price.
  -- Which sender names may use this route (owner, 13 Dec 2026): 'any' approved sender, or only those 'listed' in
  -- messaging.route_senders (some networks and partners carry only registered names). The super admin chooses.
  sender_mode text not null default 'any' check (sender_mode in ('any','listed')),
  markup_pct numeric(7,2)[],
  markup_ucr bigint[],
  check ((markup_pct is null) = (markup_ucr is null)),
  check (markup_pct is null or (cardinality(markup_pct) = cardinality(partner_ids) and cardinality(markup_ucr) = cardinality(partner_ids)
         and array_position(markup_pct, null) is null and array_position(markup_ucr, null) is null
         and 0 <= all(markup_pct) and 1000 >= all(markup_pct) and 0 <= all(markup_ucr) and 1000000000 >= all(markup_ucr))),
  updated_by uuid,
  updated_at timestamptz not null default now()
);
create unique index routes_one on messaging.routes(coalesce(tenant_id, '00000000-0000-0000-0000-000000000000'), country, network, class);

-- The sender names a 'listed' route may carry, matched without case. Platform only; saved with the route.
create table messaging.route_senders (
  route_id uuid not null references messaging.routes(id) on delete cascade,
  sender_lower text not null check (sender_lower = lower(sender_lower) and char_length(sender_lower) between 1 and 15),
  added_by uuid,
  added_at timestamptz not null default now(),
  primary key (route_id, sender_lower)
);

-- What a partner charges us per part, in its currency (minor units × 1000 for sub-kobo/sub-cent prices).
create table messaging.partner_prices (
  id bigint generated always as identity primary key,
  partner_id uuid not null references messaging.partners(id),
  country text not null check (country ~ '^[A-Z]{2}$'),
  network text not null check (network ~ '^([a-z0-9_]{1,20}|\*)$'),
  class text not null check (class in ('otp','transactional','marketing','*')),
  cost_milli_minor bigint not null check (cost_milli_minor >= 0),
  starts_at timestamptz not null default now(),
  created_by uuid
);
create index on messaging.partner_prices(partner_id, country, starts_at desc);

-- What we charge per part, in µcr. tenant_id set = a price for one business.
-- Shared price plans ("packages", sms/design/lessons-from-current-platform.md, step 10d): one set of prices many
-- businesses share, instead of a copy of the price list per customer. A business on a plan pays the plan's price
-- where the plan has one, its own price (an override) before that, and the platform's price where neither has one.
-- Platform only: plans name prices and margins a business never sees as a list.
create table messaging.price_plans (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 60),
  note text check (char_length(note) <= 300),
  -- Retired plans keep their prices for the record; a plan with businesses on it can't be retired.
  archived_at timestamptz,
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index price_plans_name on messaging.price_plans(lower(name)) where archived_at is null;

-- Which plan each business is on (none: platform prices and its own overrides only).
create table messaging.tenant_price_plans (
  tenant_id uuid primary key references identity.tenants(id),
  plan_id uuid not null references messaging.price_plans(id),
  set_by uuid,
  set_at timestamptz not null default now()
);
create index on messaging.tenant_price_plans(plan_id);

-- Businesses the super admin has allowed to send transactional messages (owner's decision on finding S-067, 13 Dec
-- 2026): a row = on. Off by default, so an unchecked business can only send marketing, which DND and promotional
-- hours protect. Platform only: a business can't turn itself on.
create table messaging.transactional_businesses (
  tenant_id uuid primary key references identity.tenants(id),
  note text check (char_length(note) <= 300),
  enabled_by uuid,
  enabled_at timestamptz not null default now()
);

create table messaging.rate_cards (
  id bigint generated always as identity primary key,
  tenant_id uuid references identity.tenants(id),
  -- A plan's price line (step 10d); never both a business and a plan on one line.
  plan_id uuid references messaging.price_plans(id),
  country text not null check (country ~ '^[A-Z]{2}$'),
  network text not null check (network ~ '^([a-z0-9_]{1,20}|\*)$'),
  class text not null check (class in ('otp','transactional','marketing','*')),
  price_ucr bigint not null check (price_ucr > 0),
  starts_at timestamptz not null default now(),
  created_by uuid,
  created_at timestamptz not null default now(),
  check (tenant_id is null or plan_id is null)
);
create index on messaging.rate_cards(country, starts_at desc);
create index on messaging.rate_cards(plan_id) where plan_id is not null;

-- A retired plan takes no new businesses and no new prices, whatever the app checked first (finding S-124): the plan
-- row is read with a share lock, so a retire running at the same moment waits or is seen.
create or replace function messaging.guard_live_plan() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare v_retired timestamptz;
begin
  if new.plan_id is null then return new; end if;
  select p.archived_at into v_retired from messaging.price_plans p where p.id = new.plan_id for share;
  if v_retired is not null then
    raise exception 'that price plan is retired' using errcode = 'check_violation', hint = 'plan_retired';
  end if;
  return new;
end $$;
create trigger guard_live_plan before insert on messaging.rate_cards for each row execute function messaging.guard_live_plan();
create trigger guard_live_plan before insert or update on messaging.tenant_price_plans for each row execute function messaging.guard_live_plan();

create table messaging.fx_rates (
  day date not null,
  base text not null check (base ~ '^[A-Z]{3}$'),
  quote text not null check (quote ~ '^[A-Z]{3}$'),
  -- Unscaled: a weak currency's rate (e.g. 0.00062) keeps every digit given (finding S-132).
  rate numeric not null check (rate > 0 and rate < 1e10),
  -- Several rates may be saved for one day (a wrong one is corrected by saving again); the newest counts (S-132).
  published_at timestamptz not null default clock_timestamp(),
  published_by uuid,
  primary key (day, base, quote, published_at)
);

-- What one credit is worth to us, in one currency, so a partner's buying price can be turned into credits for
-- cost-plus prices. Set it to what a credit nets after card fees (platform/admin/pricing-math.ts), not its list price,
-- or a small markup can still lose money. One row; no row = no cost-plus prices (rate cards only), never a free send.
create table messaging.credit_value (
  id boolean primary key default true check (id),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  minor_per_credit numeric(20,6) not null check (minor_per_credit > 0),   -- e.g. 8.5 = 8.5 cents a credit
  updated_by uuid,
  updated_at timestamptz not null default now()
);

create table messaging.content_rules (
  id uuid primary key default gen_random_uuid(),
  country text check (country ~ '^[A-Z]{2}$'),            -- null = everywhere
  network text check (network ~ '^[a-z0-9_]{1,20}$'),     -- null = every network
  applies_to text not null check (applies_to in ('text','sender')),
  pattern text not null check (char_length(pattern) between 2 and 100),
  action text not null check (action in ('block','hold','warn')),
  reason text not null check (char_length(reason) between 3 and 200),   -- shown to the customer
  created_by uuid,
  created_at timestamptz not null default now()
);

create table messaging.protected_senders (
  sender_lower text primary key check (char_length(sender_lower) between 1 and 15),
  owner_tenant_id uuid references identity.tenants(id),   -- null = nobody may use it (for example our own name)
  note text check (char_length(note) <= 200)
);

-- Numbers learned as DND from partner refusals: HMAC fingerprints only, never the number.
create table messaging.dnd_fingerprints (
  fingerprint text primary key check (fingerprint ~ '^[0-9a-f]{64}$'),
  learned_at timestamptz not null default now()
);

-- Which partner carried each message, its id there and what it cost us. Platform only.
create table messaging.message_routes (
  message_id bigint primary key references messaging.messages(id) on delete cascade,
  partner_id uuid not null references messaging.partners(id),
  partner_ref text check (char_length(partner_ref) <= 65),
  cost_milli_minor bigint check (cost_milli_minor >= 0),
  cost_currency text check (cost_currency ~ '^[A-Z]{3}$'),
  attempts smallint not null default 1 check (attempts between 1 and 5),
  updated_at timestamptz not null default now()
);
create unique index message_routes_ref on messaging.message_routes(partner_id, partner_ref) where partner_ref is not null;

-- ---------- Row-level security ----------
do $$
declare t text;
begin
  -- Business configuration. Everyone in the business (and the platform) may read; who may write differs per table
  -- (finding S-024): SMPP logins only the platform; sender names the business may only request; API keys the business
  -- makes and revokes (a trigger keeps a revoked key revoked and its limits the platform's); the carry only the gateway.
  foreach t in array array['smpp_logins','api_keys','sender_ids','charge_carry'] loop
    execute format('alter table messaging.%I enable row level security', t);
    execute format('alter table messaging.%I force row level security', t);
    execute format($p$create policy tenant_read on messaging.%I for select
      using ((select app.is_platform()) or tenant_id = (select app.current_tenant()))$p$, t);
    execute format($p$create policy platform_write on messaging.%I for all
      using ((select app.is_platform())) with check ((select app.is_platform()))$p$, t);
  end loop;
  create policy tenant_request on messaging.sender_ids for insert
    with check (tenant_id = (select app.current_tenant()) and status = 'requested' and decided_by is null and decided_at is null
                and not transactional and documents = '{}' and transactional_by is null and transactional_at is null
                and note is null and requested_by = (select app.current_user_id()));   -- S-138
  create policy tenant_make on messaging.api_keys for insert
    with check (tenant_id = (select app.current_tenant()) and status = 'active' and revoked_at is null);
  create policy tenant_revoke on messaging.api_keys for update
    using (tenant_id = (select app.current_tenant())) with check (tenant_id = (select app.current_tenant()));
  -- Business content: what the business sent and to whom. Staff read it only in a support session the owner opened,
  -- and never write it (support gate, migrations 0053 and 0061).
  foreach t in array array['messages','message_texts','campaigns','campaign_recipients','message_retries'] loop
    execute format('alter table messaging.%I enable row level security', t);
    execute format('alter table messaging.%I force row level security', t);
    execute format($p$create policy tenant_isolation on messaging.%I
      using ((select app.is_platform()) or tenant_id = (select app.current_tenant()))
      with check ((select app.is_platform()) or tenant_id = (select app.current_tenant()))$p$, t);
    execute format($p$create policy support_gate on messaging.%I as restrictive for all to public
      using (not (select app.is_staff()) or app.support_open(tenant_id)) with check (not (select app.is_staff()))$p$, t);
  end loop;
  -- Platform only: partners, routes, costs and rules. A business never sees a partner, a route or a cost.
  foreach t in array array['partners','routes','route_senders','partner_prices','rate_cards','price_plans','tenant_price_plans','transactional_businesses','fx_rates','credit_value','content_rules','protected_senders',
                           'dnd_fingerprints','message_routes'] loop
    execute format('alter table messaging.%I enable row level security', t);
    execute format('alter table messaging.%I force row level security', t);
    execute format('create policy platform_only on messaging.%I using ((select app.is_platform())) with check ((select app.is_platform()))', t);
  end loop;
end $$;

-- The app may never read a password or key hash back, or a partner's credentials: column grants leave them out.
grant select (id, tenant_id, system_id, label, allowed_cidrs, tps, max_binds, classes, status, created_by, created_at,
              password_changed_at, last_bind_at) on messaging.smpp_logins to proveandlaunch_app;
grant insert, update (password_hash, label, allowed_cidrs, tps, max_binds, classes, status, password_changed_at)
  on messaging.smpp_logins to proveandlaunch_app;
grant select (id, tenant_id, prefix, mode, label, allowed_cidrs, tps, classes, status, created_by, created_at, revoked_at, last_used_at)
  on messaging.api_keys to proveandlaunch_app;
grant insert, update (label, allowed_cidrs, tps, status, revoked_at) on messaging.api_keys to proveandlaunch_app;
grant select, insert, update on messaging.sender_ids, messaging.routes, messaging.content_rules,
  messaging.protected_senders to proveandlaunch_app;
grant delete on messaging.content_rules, messaging.protected_senders, messaging.routes to proveandlaunch_app;
grant select, insert, delete on messaging.route_senders to proveandlaunch_app;
grant select, insert, delete on messaging.transactional_businesses to proveandlaunch_app;
grant select (id, name, kind, host, port, tls, private_link, report_id_format, system_id, binds, tps, window_size, currency, status,
  demoted_at, demoted_by_hand, restored_at, has_credentials, created_at, updated_at) on messaging.partners to proveandlaunch_app;
grant insert, update (name, kind, host, port, tls, private_link, report_id_format, system_id, credentials_enc, binds, tps, window_size,
  currency, status, demoted_at, demoted_by_hand, restored_at, updated_at)
  on messaging.partners to proveandlaunch_app;
grant select, insert on messaging.partner_prices, messaging.rate_cards, messaging.fx_rates to proveandlaunch_app;
grant select, insert, update (currency, minor_per_credit, updated_by, updated_at) on messaging.credit_value to proveandlaunch_app;
grant select, insert, update (name, note, archived_at, updated_at) on messaging.price_plans to proveandlaunch_app;
grant select, insert, update (plan_id, set_by, set_at), delete on messaging.tenant_price_plans to proveandlaunch_app;
-- Campaigns: the business makes and edits drafts and adds numbers; starting, pausing and stopping go through the
-- functions below, which check the state change (a running campaign's text or list can't be changed under it).
-- Inserts name their columns (finding S-074): the app can't write a recipient's state or a campaign's counters.
grant select on messaging.campaigns, messaging.campaign_recipients to proveandlaunch_app;
grant insert (id, tenant_id, name, sender, class, text_enc, parts, encoding, per_minute, start_at, created_by, retry) on messaging.campaigns to proveandlaunch_app;
grant select, insert (message_id, tenant_id, campaign_id, retried_by) on messaging.message_retries to proveandlaunch_app;
grant insert (campaign_id, seq, tenant_id, msisdn) on messaging.campaign_recipients to proveandlaunch_app;
grant update (name, sender, class, text_enc, parts, encoding, per_minute, start_at, recipients, platform_cap_per_minute, sealed)
  on messaging.campaigns to proveandlaunch_app;
grant delete on messaging.campaign_recipients to proveandlaunch_app;
alter table messaging.campaign_limits enable row level security;
alter table messaging.campaign_limits force row level security;
create policy read_own on messaging.campaign_limits for select using (tenant_id = (select app.current_tenant()) or (select app.is_platform()));
create policy platform_write on messaging.campaign_limits for all using ((select app.is_platform())) with check ((select app.is_platform()));
grant select, insert, update on messaging.campaign_limits to proveandlaunch_app;

-- One of the platform's limits for a business: its campaign_limits row, or the default when it has none.
create or replace function messaging.campaign_limit(p_tenant uuid, p_key text) returns int
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select case p_key when 'per_minute' then coalesce(l.per_minute, 6000) when 'max_running' then coalesce(l.max_running, 5)
                    when 'max_drafts' then coalesce(l.max_drafts, 20) when 'max_waiting' then coalesce(l.max_waiting, 2000000) end
  from (select 1) one left join messaging.campaign_limits l on l.tenant_id = p_tenant
$$;
revoke all on function messaging.campaign_limit(uuid, text) from public;
-- The app's guards (invoker) call it; it only returns the business's limits, which the business may read anyway.
grant execute on function messaging.campaign_limit(uuid, text) to proveandlaunch_app;
grant select on messaging.messages, messaging.message_texts, messaging.charge_carry, messaging.message_routes,
  messaging.dnd_fingerprints to proveandlaunch_app;
-- No update on messages for the app (finding S-023): a status change could resend a message without a new charge.
-- Cancelling goes through messaging.cancel_message(), which only moves scheduled or queued to cancelled.

-- API keys: a revoked key stays revoked, and only the platform sets a key's speed (finding S-024).
create or replace function messaging.guard_api_key() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if not app.is_platform() then new.tps := 10; new.classes := '{transactional,marketing}'; end if;
    return new;
  end if;
  if old.status = 'revoked' and (new.status <> 'revoked' or new.revoked_at is distinct from old.revoked_at) then
    raise exception 'a revoked key stays revoked' using errcode = 'check_violation';
  end if;
  if not app.is_platform() and new.tps <> old.tps then
    raise exception 'only the platform sets a key''s speed' using errcode = 'insufficient_privilege';
  end if;
  if not app.is_platform() and new.classes is distinct from old.classes then
    raise exception 'only the platform sets a key''s message types' using errcode = 'insufficient_privilege';
  end if;
  if new.status = 'revoked' and new.revoked_at is null then new.revoked_at := now(); end if;
  return new;
end $$;
create trigger guard_api_key before insert or update on messaging.api_keys for each row execute function messaging.guard_api_key();

-- Cancels one of the caller's own messages that hasn't gone yet (scheduled or queued). Anything further along can't be
-- cancelled. Returns true when it was. The caller writes the audit entry in the same transaction.
create or replace function messaging.cancel_message(p_id bigint) returns boolean
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare n int;
begin
  if app.current_tenant() is null or app.current_role() not in ('owner','marketing_lead','marketing_member','system') then
    raise exception 'cancel_message needs a business context' using errcode = 'insufficient_privilege';
  end if;
  update messaging.messages set status = 'cancelled', done_at = now()
   where id = p_id and tenant_id = app.current_tenant() and status in ('scheduled','queued');
  get diagnostics n = row_count;
  return n = 1;
end $$;
revoke all on function messaging.cancel_message(bigint) from public;
grant execute on function messaging.cancel_message(bigint) to proveandlaunch_app;

-- Campaigns: only a draft's content changes, a business never sets its own ceiling, and numbers are added or removed
-- only while it is a draft (so the gateway never feeds a list that is changing under it).
create or replace function messaging.guard_campaign() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if not app.is_platform() then
      new.status := 'draft'; new.platform_cap_per_minute := null; new.accepted := 0; new.refused := 0; new.recipients := 0;
      new.status_reason := null; new.started_at := null; new.finished_at := null; new.reviewed := false; new.sealed := false;
      -- Who made it comes from the signed session, never from the insert (accountability rule).
      new.created_by := app.current_user_id();
      -- Drafts are capped per business (finding S-071); the lock stops two inserts both counting 19.
      perform pg_advisory_xact_lock(hashtextextended('sms-campaign-drafts:' || new.tenant_id::text, 0));
      if (select count(*) from messaging.campaigns c where c.tenant_id = new.tenant_id and c.status = 'draft')
           >= messaging.campaign_limit(new.tenant_id, 'max_drafts') then
        raise exception 'too many draft campaigns' using errcode = 'check_violation', hint = 'campaign_drafts';
      end if;
    end if;
    return new;
  end if;
  if not app.is_platform() and new.platform_cap_per_minute is distinct from old.platform_cap_per_minute then
    raise exception 'only the platform sets a campaign''s ceiling' using errcode = 'insufficient_privilege';
  end if;
  if not app.is_platform() and (new.reviewed is distinct from old.reviewed or new.created_by is distinct from old.created_by) then
    raise exception 'only the platform marks a campaign reviewed' using errcode = 'insufficient_privilege';
  end if;
  -- A retry draft keeps the failed messages' text, sender and class, and a seal never comes off (finding S-115).
  if not app.is_platform() and (new.retry is distinct from old.retry or (old.sealed and not new.sealed)
       or (old.retry and (new.text_enc, new.sender, new.class, new.parts, new.encoding)
                         is distinct from (old.text_enc, old.sender, old.class, old.parts, old.encoding)))
     and current_user <> (select tableowner from pg_tables where schemaname = 'messaging' and tablename = 'campaigns') then
    raise exception 'a retry draft''s message can''t be changed' using errcode = 'check_violation';
  end if;
  if old.sealed and new.recipients is distinct from old.recipients
     and current_user <> (select tableowner from pg_tables where schemaname = 'messaging' and tablename = 'campaigns') then
    raise exception 'a sealed campaign''s numbers can''t be changed' using errcode = 'check_violation';
  end if;
  -- The owner (the definer functions: the 90-day purge blanks a finished campaign's text) is the only exception.
  if old.status <> 'draft' and (new.text_enc, new.sender, new.class, new.parts, new.encoding, new.recipients)
       is distinct from (old.text_enc, old.sender, old.class, old.parts, old.encoding, old.recipients)
     and current_user <> (select tableowner from pg_tables where schemaname = 'messaging' and tablename = 'campaigns') then
    raise exception 'only a draft campaign can be changed' using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger guard_campaign before insert or update on messaging.campaigns for each row execute function messaging.guard_campaign();

-- Runs as the caller (not security definer), so current_user tells the gateway's functions (run as the owner) apart
-- from the app.
create or replace function messaging.guard_campaign_recipients() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare v_status text; v_sealed boolean; v_campaign uuid := coalesce(new.campaign_id, old.campaign_id);
begin
  select c.status, c.sealed into v_status, v_sealed from messaging.campaigns c where c.id = v_campaign;
  if v_sealed and tg_op = 'DELETE' and current_user <> (select tableowner from pg_tables where schemaname = 'messaging' and tablename = 'campaign_recipients') then
    raise exception 'a sealed campaign''s numbers can''t be changed' using errcode = 'check_violation';
  end if;
  -- The gateway's own updates (state) run as the owner through gw_campaign_mark; everyone else only touches drafts.
  if v_status is distinct from 'draft' and current_user <> (select tableowner from pg_tables where schemaname = 'messaging' and tablename = 'campaign_recipients') then
    raise exception 'numbers can be changed only while the campaign is a draft' using errcode = 'check_violation';
  end if;
  return coalesce(new, old);
end $$;
create trigger guard_campaign_recipients before update or delete on messaging.campaign_recipients
  for each row execute function messaging.guard_campaign_recipients();

-- Inserts are checked once per statement, not per number (finding S-071: a 50,000-number upload ran two lookups for
-- every row): every campaign written to must be a draft, and the business's waiting numbers stay under its limit.
-- Invoker, like the row guard; the count reads only the caller's own rows through RLS, which is all it needs.
create or replace function messaging.guard_campaign_recipients_insert() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare v_tenant uuid;
begin
  if exists (select 1 from (select distinct campaign_id from new_rows) n
               left join messaging.campaigns c on c.id = n.campaign_id where c.status is distinct from 'draft') then
    raise exception 'numbers can be changed only while the campaign is a draft' using errcode = 'check_violation';
  end if;
  if exists (select 1 from (select distinct campaign_id from new_rows) n join messaging.campaigns c on c.id = n.campaign_id where c.sealed) then
    raise exception 'a sealed campaign''s numbers can''t be changed' using errcode = 'check_violation';
  end if;
  for v_tenant in select distinct tenant_id from new_rows loop
    if (select count(*) from messaging.campaign_recipients r where r.tenant_id = v_tenant and r.state = 0)
         > messaging.campaign_limit(v_tenant, 'max_waiting') then
      raise exception 'too many numbers waiting' using errcode = 'check_violation', hint = 'campaign_waiting';
    end if;
  end loop;
  return null;
end $$;
create trigger guard_campaign_recipients_insert after insert on messaging.campaign_recipients
  referencing new table as new_rows for each statement execute function messaging.guard_campaign_recipients_insert();

/*
 * Starts, pauses, resumes or stops a campaign. Start: a draft with numbers becomes running (from p_start_at or now).
 * Stop: its scheduled, queued and held messages are cancelled (charges stand, owner's rule); numbers not yet released
 * are never sent. A business acts on its own campaigns, within its limit of running ones (finding S-070); it can't
 * resume one the platform paused or one held for review. The super admin can pause, resume or stop any campaign
 * (finding S-075); resuming one held for review marks it reviewed. Returns false when the change isn't allowed.
 */
create or replace function messaging.set_campaign_state(p_id uuid, p_action text, p_start_at timestamptz default null) returns boolean
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare v record; n int; v_platform boolean := app.is_platform();
begin
  if not v_platform and (app.current_tenant() is null or app.current_role() not in ('owner','marketing_lead','marketing_member','system')) then
    raise exception 'set_campaign_state needs a business context' using errcode = 'insufficient_privilege';
  end if;
  -- The owner role bypasses RLS, so the business's own campaigns are picked out here.
  select * into v from messaging.campaigns c where c.id = p_id and (v_platform or c.tenant_id = app.current_tenant()) for update;
  if v.id is null then return false; end if;
  if p_action in ('start','resume') and not v_platform then
    -- Serialised per business, so two starts can't both see 4 running.
    perform pg_advisory_xact_lock(hashtextextended('sms-campaign-running:' || v.tenant_id::text, 0));
    if (select count(*) from messaging.campaigns c where c.tenant_id = v.tenant_id and c.status in ('running','paused') and c.id <> p_id)
         >= messaging.campaign_limit(v.tenant_id, 'max_running') then
      raise exception 'too many running campaigns' using errcode = 'check_violation', hint = 'campaign_running';
    end if;
  end if;
  if p_action = 'start' and v.status = 'draft' and not v_platform then
    if p_start_at is not null and (p_start_at > now() + interval '30 days') then return false; end if;
    -- Counted here, not taken from the row, so the number shown and charged against is the real list.
    select count(*) into n from messaging.campaign_recipients r where r.campaign_id = p_id;
    if n = 0 then return false; end if;
    update messaging.campaigns set status = 'running', status_reason = null, recipients = n, start_at = coalesce(p_start_at, now()), started_at = now() where id = p_id;
  elsif p_action = 'pause' and v.status = 'running' then
    update messaging.campaigns set status = 'paused', status_reason = case when v_platform then 'by_platform' else 'by_business' end where id = p_id;
  elsif p_action = 'resume' and v.status = 'paused' and (v_platform or coalesce(v.status_reason, '') not in ('by_platform','review','blocked')) then
    -- Nothing goes out on a check from before the pause (S-180): the next check starts again from the first waiting number.
    update messaging.campaigns set status = 'running', status_reason = null,
           reviewed = reviewed or (v_platform and v.status_reason = 'review'), screened_at = null
     where id = p_id;
  elsif p_action = 'stop' and v.status in ('draft','running','paused') then
    update messaging.campaigns set status = 'stopped', status_reason = case when v_platform then 'by_platform' else 'by_business' end, finished_at = now() where id = p_id;
    update messaging.messages set status = 'cancelled', done_at = now()
     where campaign_id = p_id and tenant_id = v.tenant_id and status in ('scheduled','queued','held');
  else
    return false;
  end if;
  return true;
end $$;
revoke all on function messaging.set_campaign_state(uuid, text, timestamptz) from public;
-- Which business a campaign belongs to and why it is paused, for the super admin's stop and resume (the audit entry
-- names the business). Campaign rows sit behind the support gate, which a stop for abuse must not need opening.
create or replace function messaging.platform_campaign_info(p_id uuid) returns table (tenant_id uuid, status_reason text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select c.tenant_id, c.status_reason from messaging.campaigns c where c.id = p_id and app.is_platform()
$$;
revoke all on function messaging.platform_campaign_info(uuid) from public;
grant execute on function messaging.platform_campaign_info(uuid) to proveandlaunch_app;
grant execute on function messaging.set_campaign_state(uuid, text, timestamptz) to proveandlaunch_app;

-- Whether a business may send from this name in this country (finding S-027): approved for it, and not a protected
-- name that belongs to someone else.
create or replace function messaging.sender_ok(p_tenant uuid, p_country text, p_sender text) returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from messaging.sender_ids s where s.tenant_id = p_tenant and s.country = p_country
                   and s.status = 'approved' and lower(s.sender) = lower(p_sender))
     and not exists (select 1 from messaging.protected_senders p where p.sender_lower = lower(p_sender)
                   and p.owner_tenant_id is distinct from p_tenant)
$$;
revoke all on function messaging.sender_ok(uuid, text, text) from public;

-- ---------- Cost-plus prices (buying price + markup per route partner) ----------

-- Digits after the decimal point in a currency's minor unit (ISO 4217), so a cost in one currency's minor units can be
-- turned into another's. Null for a currency not listed here (a typo, or a 4-digit unit like CLF): its partner is not
-- priced, rather than priced 100 times off (finding S-133). Add a currency here before a partner bills in it.
create or replace function messaging.minor_digits(p_currency text) returns int
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case
    when p_currency in ('JPY','KRW','VND','CLP','ISK','PYG','UGX','RWF','BIF','DJF','GNF','KMF','XAF','XOF','XPF','VUV') then 0
    when p_currency in ('BHD','IQD','JOD','KWD','LYD','OMR','TND') then 3
    when p_currency in ('USD','EUR','GBP','NGN','GHS','KES','ZAR','TZS','ZMW','MWK','BWP','NAD','LSL','SZL','MZN','AOA','ETB',
                        'EGP','MAD','DZD','SLE','LRD','GMD','CDF','SDG','SSP','SOS','ERN','MUR','SCR','MGA','CVE','STN',
                        'AED','SAR','QAR','ILS','TRY','INR','PKR','BDT','LKR','NPR','CNY','HKD','SGD','MYR','IDR','PHP',
                        'THB','TWD','AUD','NZD','CAD','MXN','BRL','ARS','COP','PEN','CHF','SEK','NOK','DKK','PLN','CZK',
                        'HUF','RON','BGN','UAH','RUB','KZT','GEL','AMD','AZN','UZS','JMD','TTD','BBD','XCD','DOP','GTQ',
                        'HNL','NIO','CRC','PAB','BOB','UYU','ZWG') then 2
  end
$$;
revoke all on function messaging.minor_digits(text) from public;
grant execute on function messaging.minor_digits(text) to proveandlaunch_app;

-- How many units of p_to one unit of p_from buys, from the newest rate in the last 7 days. A rate saved the direct way
-- wins over the reverse on the same day, and the newest saved wins within a day, so a corrected rate takes over
-- (finding S-132). Null when there is none: an old rate could sell below cost after a devaluation.
create or replace function messaging.fx(p_from text, p_to text) returns numeric
language sql stable set search_path = pg_catalog, pg_temp as $$
  select case when p_from = p_to then 1::numeric else (
    select x.rate from (
      select f.rate, f.day, 0 dir, f.published_at from messaging.fx_rates f
      where f.base = p_from and f.quote = p_to and f.day between current_date - 7 and current_date
      union all
      select 1 / f.rate, f.day, 1, f.published_at from messaging.fx_rates f
      where f.base = p_to and f.quote = p_from and f.day between current_date - 7 and current_date
    ) x order by x.day desc, x.dir, x.published_at desc limit 1) end
$$;
revoke all on function messaging.fx(text, text) from public;
grant execute on function messaging.fx(text, text) to proveandlaunch_app;

-- One partner's buying price for a destination, turned into µcr (not rounded): its most specific price in force
-- (exact network, then exact class, as the gateway picks it), converted with messaging.fx into the credit's currency
-- and divided by what a credit is worth. Security invoker: the super admin's console reads it under row-level
-- security, a business sees nothing, and messaging.markup_price (security definer) reads it for the charge.
create or replace function messaging.partner_cost_ucr(p_partner uuid, p_country text, p_network text, p_class text)
returns table (cost_milli_minor bigint, currency text, cost_ucr numeric)
language sql stable set search_path = pg_catalog, pg_temp as $$
  select c.cost_milli_minor, p.currency,
         c.cost_milli_minor * messaging.fx(p.currency, v.currency) * power(10::numeric, messaging.minor_digits(v.currency) - messaging.minor_digits(p.currency))
           * 1000 / v.minor_per_credit
  from messaging.partners p
  cross join messaging.credit_value v
  cross join lateral (select pp.cost_milli_minor from messaging.partner_prices pp
                      where pp.partner_id = p.id and pp.country = p_country and pp.network in (p_network, '*')
                        and pp.class in (p_class, '*') and pp.starts_at <= now()
                      order by (pp.network = '*'), (pp.class = '*'), pp.starts_at desc, pp.id desc limit 1) c
  where p.id = p_partner
$$;
revoke all on function messaging.partner_cost_ucr(uuid, text, text, text) from public;
grant execute on function messaging.partner_cost_ucr(uuid, text, text, text) to proveandlaunch_app;

-- The route that carries a business's message: its own route first, then the platform's; exact network, then exact
-- class, before '*' (the same order as the gateway's RouteTable.candidates).
-- Security invoker: the console reads it under row-level security (a business finds no route).
create or replace function messaging.route_for_message(p_tenant uuid, p_country text, p_network text, p_class text) returns uuid
language sql stable set search_path = pg_catalog, pg_temp as $$
  select r.id from messaging.routes r
  where r.country = p_country and r.network in (p_network, '*') and r.class in (p_class, '*')
    and (r.tenant_id = p_tenant or r.tenant_id is null)
  order by (r.tenant_id is null), (r.network = '*'), (r.class = '*') limit 1
$$;
revoke all on function messaging.route_for_message(uuid, text, text, text) from public;
grant execute on function messaging.route_for_message(uuid, text, text, text) to proveandlaunch_app;

-- Whether this sender may send this class on the route that would carry it (owner, 13 Dec 2026): transactional only
-- for a business the super admin turned it on for, from a sender name approved for it with documents, and on a 'listed' route only a name on its list. No route = the
-- built-in fallback, which has no list. Security definer: the business never sees the route or its list.
create or replace function messaging.sender_allowed(p_tenant uuid, p_country text, p_network text, p_class text, p_sender text) returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select case
    when p_class in ('transactional', 'otp') and not exists (select 1 from messaging.transactional_businesses b where b.tenant_id = p_tenant)
      then 'business_not_transactional'
    when p_class in ('transactional', 'otp') and not exists (select 1 from messaging.sender_ids s where s.tenant_id = p_tenant
           and s.country = p_country and s.status = 'approved' and s.transactional and lower(s.sender) = lower(p_sender))
      then 'sender_not_transactional'
    when exists (select 1 from messaging.routes r where r.id = messaging.route_for_message(p_tenant, p_country, p_network, p_class)
           and r.sender_mode = 'listed'
           and not exists (select 1 from messaging.route_senders x where x.route_id = r.id and x.sender_lower = lower(p_sender)))
      then 'sender_not_on_route'
  end
$$;
revoke all on function messaging.sender_allowed(uuid, text, text, text, text) from public;

-- The cost-plus price per part in µcr: each partner on the route that can carry (active or demoted; paused never) is
-- priced at its buying price plus its own markup, and the highest of those is charged. We charge at acceptance with no
-- refunds, and the gateway may still fail over, trickle to a demoted partner or meet a partner with no price, so the
-- charge must cover whichever partner carries (finding S-129). If any partner that can carry has no buying price or no
-- rate from the last 7 days, there is no cost-plus price at all and the next level applies. A price of 0 is no price
-- (finding S-130). Null when the route has no markups: the next level applies, or the message is refused.
create or replace function messaging.markup_price(p_tenant uuid, p_country text, p_network text, p_class text) returns bigint
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
  r messaging.routes;
  v_cost numeric;
  v_sell numeric;
  v_best numeric;
begin
  select * into r from messaging.routes x where x.id = messaging.route_for_message(p_tenant, p_country, p_network, p_class);
  if not found or r.markup_pct is null then return null; end if;
  for i in 1 .. cardinality(r.partner_ids) loop
    continue when not exists (select 1 from messaging.partners p where p.id = r.partner_ids[i] and p.status in ('active', 'demoted'));
    v_cost := null;
    select c.cost_ucr into v_cost from messaging.partner_cost_ucr(r.partner_ids[i], p_country, p_network, p_class) c;
    if v_cost is null then return null; end if;
    v_sell := ceil(v_cost * (1 + r.markup_pct[i] / 100) + r.markup_ucr[i]);
    v_best := greatest(v_best, v_sell);
  end loop;
  return nullif(v_best, 0)::bigint;
end $$;
revoke all on function messaging.markup_price(uuid, text, text, text) from public;

-- ---------- The gateway's functions ----------

-- A price per part in µcr, in four levels: the business's own price (an override), then its plan's, then the cost-plus
-- price of its route (buying price + markup, messaging.markup_price), then the platform's list price. Within a rate
-- card level an exact network and class before '*', then the newest that has started. A level wins over the next
-- whatever its detail, so an override of '*' covers everything for that business. Null when nothing matches (the
-- message is refused, never sent free). gw_prices, gw_markup_prices and the gateway's PgPriceBook keep this order.
create or replace function messaging.price_for(p_tenant uuid, p_country text, p_network text, p_class text) returns bigint
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(
    (select r.price_ucr from messaging.rate_cards r
     where r.country = p_country and r.network in (p_network, '*') and r.class in (p_class, '*') and r.starts_at <= now()
       and (r.tenant_id = p_tenant
            or r.plan_id = (select tp.plan_id from messaging.tenant_price_plans tp where tp.tenant_id = p_tenant))
     order by case when r.tenant_id is not null then 0 else 1 end,
              (r.network = '*'), (r.class = '*'), r.starts_at desc, r.id desc   -- id: the later of two lines from the same moment (S-125)
     limit 1),
    messaging.markup_price(p_tenant, p_country, p_network, p_class),
    (select r.price_ucr from messaging.rate_cards r
     where r.country = p_country and r.network in (p_network, '*') and r.class in (p_class, '*') and r.starts_at <= now()
       and r.tenant_id is null and r.plan_id is null
     order by (r.network = '*'), (r.class = '*'), r.starts_at desc, r.id desc
     limit 1))
$$;
revoke all on function messaging.price_for(uuid, text, text, text) from public;

-- Any business's price, for the super admin's price screens only (a business asks with messaging.my_price).
create or replace function messaging.platform_price_for(p_tenant uuid, p_country text, p_network text, p_class text) returns bigint
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select messaging.price_for(p_tenant, p_country, p_network, p_class) where app.is_platform()
$$;
revoke all on function messaging.platform_price_for(uuid, text, text, text) from public;
grant execute on function messaging.platform_price_for(uuid, text, text, text) to proveandlaunch_app;

-- The console's traffic figures (screens, 14 Dec 2026): counts only, never a number, a text or a business, so the
-- super admin sees the queue without the support gate opening any business's messages. Counts stop at 1,000,001 so a
-- full queue can't make the console slow; the page shows "1,000,000+".
create index messages_held on messaging.messages(accepted_at) where status = 'held';
create or replace function messaging.platform_overview() returns table(waiting bigint, held bigint, oldest_waiting timestamptz, accepted_hour bigint, running_campaigns bigint)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select (select count(*) from (select 1 from messaging.messages where status in ('scheduled','queued','submitting') limit 1000001) w),
         (select count(*) from (select 1 from messaging.messages where status = 'held' limit 1000001) h),
         (select min(release_at) from messaging.messages where status in ('scheduled','queued','submitting') and release_at <= now()),
         (select count(*) from (select 1 from messaging.messages where accepted_at > now() - interval '1 hour' limit 1000001) a),
         (select count(*) from messaging.campaigns where status = 'running')
  where app.is_platform()
$$;
revoke all on function messaging.platform_overview() from public;
grant execute on function messaging.platform_overview() to proveandlaunch_app;

-- The calling business's own price (the app's estimate), so the app can never ask about another business's price.
create or replace function messaging.my_price(p_country text, p_network text, p_class text) returns bigint
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select messaging.price_for(app.current_tenant(), p_country, p_network, p_class) where app.current_tenant() is not null
$$;
revoke all on function messaging.my_price(text, text, text) from public;
grant execute on function messaging.my_price(text, text, text) to proveandlaunch_app;

-- The caller's business's SMS balance in µcr, less the carried fraction: what a campaign can still spend.
-- Whether the caller's business may send transactional messages (the super admin's switch), for the app's checks.
create or replace function messaging.my_transactional() returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from messaging.transactional_businesses b where b.tenant_id = app.current_tenant())
$$;
revoke all on function messaging.my_transactional() from public;
grant execute on function messaging.my_transactional() to proveandlaunch_app;

create or replace function messaging.my_sms_balance() returns bigint
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select billing.sms_balance_ucr(app.current_tenant()) - coalesce((select c.ucr from messaging.charge_carry c where c.tenant_id = app.current_tenant()), 0)
  where app.current_tenant() is not null
$$;
revoke all on function messaging.my_sms_balance() from public;
grant execute on function messaging.my_sms_balance() to proveandlaunch_app;

-- An SMPP login for the bind check. Returns nothing for an unknown system_id (the gateway answers the same either way).
create or replace function messaging.gw_login(p_system_id text)
returns table (login_id uuid, tenant_id uuid, password_hash text, allowed_cidrs text[], tps int, max_binds int,
               classes text[], status text, can_text boolean, senders text[])
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select l.id, l.tenant_id, l.password_hash, l.allowed_cidrs, l.tps, l.max_binds, l.classes, l.status, identity.can_text(l.tenant_id),
         coalesce((select array_agg(distinct s.sender) from messaging.sender_ids s where s.tenant_id = l.tenant_id and s.status = 'approved'), '{}')
  from messaging.smpp_logins l where l.system_id = lower(p_system_id)
$$;

-- Every price in force now, for the gateway's early "no price" check (gw_accept still prices each message itself):
-- business overrides (tenant_id), plan lines (plan_id) and platform prices (both null), newest per key.
create or replace function messaging.gw_prices()
returns table (tenant_id uuid, country text, network text, class text, price_ucr bigint, plan_id uuid)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select distinct on (coalesce(r.tenant_id, '00000000-0000-0000-0000-000000000000'), coalesce(r.plan_id, '00000000-0000-0000-0000-000000000000'), r.country, r.network, r.class)
         r.tenant_id, r.country, r.network, r.class, r.price_ucr, r.plan_id
  from messaging.rate_cards r where r.starts_at <= now()
  order by coalesce(r.tenant_id, '00000000-0000-0000-0000-000000000000'), coalesce(r.plan_id, '00000000-0000-0000-0000-000000000000'),
           r.country, r.network, r.class, r.starts_at desc, r.id desc
$$;

-- Which plan each business is on, loaded with gw_prices so the gateway prices in the same three levels as price_for.
create or replace function messaging.gw_tenant_plans() returns table (tenant_id uuid, plan_id uuid)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select tp.tenant_id, tp.plan_id from messaging.tenant_price_plans tp
$$;

-- Cost-plus prices in force now, for the gateway's early "no price" check and expected charge (gw_accept prices each
-- message itself through messaging.price_for, so a stale or rough line here never mischarges). One line per route
-- owner (a business or the platform) and each network and class the route can carry: its own, or for a '*' route
-- every network its partners have a buying price for, and '*'. Every route is listed, and a route with no cost-plus
-- price has a null price: the gateway stops at the first route that matches, as price_for does, instead of falling
-- through to a less exact route's price (finding S-131).
create or replace function messaging.gw_markup_prices()
returns table (tenant_id uuid, country text, network text, class text, price_ucr bigint)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select distinct on (k.tenant_id, k.country, k.network, k.class) k.tenant_id, k.country, k.network, k.class, k.price
  from (
    select r.tenant_id, r.country, n.network, c.class, messaging.markup_price(r.tenant_id, r.country, n.network, c.class) price
    from messaging.routes r
    cross join lateral (select r.network where r.network <> '*'
                        union select '*' where r.network = '*'
                        union select pp.network from messaging.partner_prices pp
                              where r.network = '*' and pp.country = r.country and pp.partner_id = any(r.partner_ids) and pp.network <> '*') n(network)
    cross join lateral (select r.class where r.class <> '*'
                        union select x from unnest(array['otp','transactional','marketing','*']) x where r.class = '*') c(class)
  ) k
  order by k.tenant_id, k.country, k.network, k.class
$$;

-- Every allowed range of every active login: the front door closes connections from anywhere else before a bind.
create or replace function messaging.gw_allowed_ranges() returns setof text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select distinct unnest(allowed_cidrs) from messaging.smpp_logins where status = 'active'
$$;

-- An HTTP key by its prefix, for the gateway to compare the secret's hash in constant time.
create or replace function messaging.gw_api_key(p_prefix text)
returns table (key_id uuid, tenant_id uuid, secret_hash text, mode text, allowed_cidrs text[], tps int, status text, can_text boolean,
               senders text[], classes text[])
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select k.id, k.tenant_id, k.secret_hash, k.mode, k.allowed_cidrs, k.tps, k.status, identity.can_text(k.tenant_id),
         coalesce((select array_agg(distinct s.sender) from messaging.sender_ids s where s.tenant_id = k.tenant_id and s.status = 'approved'), '{}'),
         k.classes
  from messaging.api_keys k where k.prefix = p_prefix
$$;

-- Records a successful bind (for the console) without giving the gateway any table rights.
create or replace function messaging.gw_bound(p_login uuid) returns void
language sql volatile security definer set search_path = pg_catalog, pg_temp as $$
  update messaging.smpp_logins set last_bind_at = now() where id = p_login
$$;

/*
 * Saves an accepted batch and charges it, all or nothing. p_door 'smpp' or 'http'; p_cred the login or key id; p_items
 * a JSON array (at most 1,000) of {ref, msisdn, country, network, class, sender, parts, encoding, expires_at, release_at?,
 * customer_ref?, text_enc}. Returns {"ok":true,"ids":[…],"prices":[…]} in item order, or {"ok":false,"code":…,"index":…}
 * with code no_login | not_allowed | bad_sender | no_price | no_credit | bad_item | duplicate. Nothing is saved or charged on a refusal.
 */
create or replace function messaging.gw_accept(p_door text, p_cred uuid, p_items jsonb) returns jsonb
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_tenant uuid; v_classes text[]; v_status text; v_test boolean := false; v_why text;
  v_n int; v_total bigint := 0; v_parts int := 0; v_prices bigint[] := '{}'; v_price bigint;
  v_carry bigint; v_avail bigint; v_new bigint; v_ids bigint[];
  it jsonb; i int := 0;
begin
  if p_door = 'smpp' then
    select l.tenant_id, l.classes, l.status into v_tenant, v_classes, v_status from messaging.smpp_logins l where l.id = p_cred;
  elsif p_door = 'http' then
    select k.tenant_id, k.classes, case when k.status = 'active' then 'active' else 'off' end, k.mode = 'test'
      into v_tenant, v_classes, v_status, v_test from messaging.api_keys k where k.id = p_cred;
  elsif p_door = 'web' then
    -- A campaign's numbers: only its own class, and only while it runs (a pause or stop takes effect at once).
    select c.tenant_id, array[c.class], case when c.status = 'running' then 'active' else 'off' end
      into v_tenant, v_classes, v_status from messaging.campaigns c where c.id = p_cred;
  end if;
  if v_tenant is null or v_status <> 'active' then return jsonb_build_object('ok', false, 'code', 'no_login'); end if;
  if not identity.can_text(v_tenant) then return jsonb_build_object('ok', false, 'code', 'not_allowed'); end if;
  if jsonb_typeof(p_items) <> 'array' then return jsonb_build_object('ok', false, 'code', 'bad_item', 'index', 0); end if;
  v_n := jsonb_array_length(p_items);
  if v_n < 1 or v_n > 1000 then return jsonb_build_object('ok', false, 'code', 'bad_item', 'index', 0); end if;

  for it in select value from jsonb_array_elements(p_items) loop
    if not (it->>'class' = any(v_classes)) then return jsonb_build_object('ok', false, 'code', 'not_allowed', 'index', i); end if;
    if coalesce((it->>'parts')::int, 0) not between 1 and 10 then return jsonb_build_object('ok', false, 'code', 'bad_item', 'index', i); end if;
    -- Times (finding S-028): the message must be able to go before it expires, at most 30 days ahead, and live at most
    -- 72 hours after its release, so nothing is charged that can only expire.
    if (it->>'expires_at') is null
       or (it->>'expires_at')::timestamptz <= coalesce((it->>'release_at')::timestamptz, now())
       or coalesce((it->>'release_at')::timestamptz, now()) > now() + interval '30 days'
       or (it->>'expires_at')::timestamptz > coalesce((it->>'release_at')::timestamptz, now()) + interval '72 hours' then
      return jsonb_build_object('ok', false, 'code', 'bad_item', 'index', i);
    end if;
    if not messaging.sender_ok(v_tenant, it->>'country', it->>'sender') then
      return jsonb_build_object('ok', false, 'code', 'bad_sender', 'index', i);
    end if;
    -- Transactional only from a documented sender; a 'listed' route only from a name on its list.
    v_why := messaging.sender_allowed(v_tenant, it->>'country', it->>'network', it->>'class', it->>'sender');
    if v_why is not null then return jsonb_build_object('ok', false, 'code', v_why, 'index', i); end if;
    v_price := messaging.price_for(v_tenant, it->>'country', it->>'network', it->>'class');
    if v_price is null then return jsonb_build_object('ok', false, 'code', 'no_price', 'index', i); end if;
    v_price := v_price * (it->>'parts')::int;
    v_prices := v_prices || v_price;
    v_total := v_total + v_price;
    v_parts := v_parts + (it->>'parts')::int;
    i := i + 1;
  end loop;

  -- Test keys run every check, then stop: nothing saved, nothing charged.
  if v_test then
    return jsonb_build_object('ok', true, 'test', true, 'ids', '[]'::jsonb, 'prices', to_jsonb(v_prices));
  end if;

  -- One charge at a time per business: the carry row is the lock, so two batches can't both spend the last credit.
  insert into messaging.charge_carry(tenant_id) values (v_tenant) on conflict (tenant_id) do nothing;
  select ucr into v_carry from messaging.charge_carry where tenant_id = v_tenant for update;
  v_avail := billing.sms_balance_ucr(v_tenant) - v_carry;
  if v_total > v_avail then return jsonb_build_object('ok', false, 'code', 'no_credit'); end if;
  v_new := v_carry + v_total;
  perform billing.sms_charge(v_tenant, (v_new / 1000000)::int, v_parts);
  update messaging.charge_carry set ucr = v_new % 1000000, updated_at = now() where tenant_id = v_tenant;

  with src as (
    select e.value v, e.ord from jsonb_array_elements(p_items) with ordinality e(value, ord)
  ), ins as (
    insert into messaging.messages(tenant_id, ref, door, login_id, api_key_id, campaign_id, customer_ref, report_url, sender, msisdn, country, network, class,
                                   parts, encoding, status, wants_receipt, price_ucr, release_at, expires_at)
    select v_tenant, v->>'ref', p_door, case when p_door = 'smpp' then p_cred end, case when p_door = 'http' then p_cred end,
           case when p_door = 'web' then p_cred end,
           nullif(v->>'customer_ref', ''), case when p_door = 'http' then nullif(v->>'report_url', '') end, v->>'sender', (v->>'msisdn')::bigint, v->>'country', v->>'network', v->>'class',
           (v->>'parts')::smallint, v->>'encoding',
           -- Held by a content rule (finding S-033): saved as held, so a restart can never send it unreviewed.
           case when coalesce((v->>'held')::boolean, false) then 'held'
                when coalesce((v->>'release_at')::timestamptz, now()) > now() then 'scheduled' else 'queued' end,
           coalesce((v->>'receipt')::boolean, true),
           v_prices[ord], coalesce((v->>'release_at')::timestamptz, now()), (v->>'expires_at')::timestamptz
    from src order by ord
    returning id, msisdn
  )
  -- Identity values are handed out in insert order and the insert reads src in item order, so sorting the new ids
  -- gives them back in item order.
  select array_agg(id order by id) into v_ids from ins;

  insert into messaging.message_texts(message_id, tenant_id, text_enc)
  select v_ids[e.ord], v_tenant, e.value->>'text_enc'
  from jsonb_array_elements(p_items) with ordinality e(value, ord)
  where e.value ? 'text_enc';

  return jsonb_build_object('ok', true, 'ids', to_jsonb(v_ids), 'prices', to_jsonb(v_prices));
exception
  when invalid_text_representation or numeric_value_out_of_range or check_violation or not_null_violation
       or invalid_datetime_format or datetime_field_overflow then
    return jsonb_build_object('ok', false, 'code', 'bad_item');
  when unique_violation then
    -- A ref already saved: refuse rather than save twice. When the gateway retries a save whose answer it lost, it
    -- asks gw_accepted for the first result instead of charging again (finding S-031).
    return jsonb_build_object('ok', false, 'code', 'duplicate');
end $$;

-- The result of a save the gateway made but never heard back from (a lost answer, finding S-031): the message's
-- row id and price, only if it was saved under this same login or key. Lets a retry return the first answer
-- instead of charging twice.
create or replace function messaging.gw_accepted(p_door text, p_cred uuid, p_ref text) returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce((select jsonb_build_object('ok', true, 'ids', jsonb_build_array(m.id), 'prices', jsonb_build_array(m.price_ucr))
     from messaging.messages m
    where m.ref = p_ref and m.door = p_door
      and ((p_door = 'smpp' and m.login_id = p_cred) or (p_door = 'http' and m.api_key_id = p_cred)
           -- A campaign number taken again after a restart (its ref is fixed): the first acceptance stands.
           or (p_door = 'web' and m.campaign_id = p_cred))),
    jsonb_build_object('ok', false, 'code', 'not_found'))
$$;

-- Claims messages for sending (finding S-032): moves them from queued to submitting before anything leaves, and
-- returns only the ones it moved. A message claimed once is never claimed again, so a crash, a restart or a second
-- gateway can't send it twice; one caught mid-send is reported as unknown, not resent.
create or replace function messaging.gw_claim(p_ids bigint[]) returns bigint[]
language sql volatile security definer set search_path = pg_catalog, pg_temp as $$
  with c as (
    update messaging.messages set status = 'submitting', submitted_at = coalesce(submitted_at, now())
     where id = any(p_ids) and status in ('queued','scheduled') and cardinality(p_ids) <= 1000
    returning id)
  select coalesce(array_agg(id), '{}') from c
$$;

-- Only one gateway sends at a time (finding S-032): a session lock the gateway takes at start on its own connection
-- and holds while it runs. A second gateway (for example during a deploy) gets false and refuses to start.
create or replace function messaging.gw_lease() returns boolean
language sql volatile set search_path = pg_catalog, pg_temp as $$
  select pg_try_advisory_lock(hashtextextended('messaging.gateway', 0))
$$;

-- The super admin releases or refuses a message a content rule held (finding S-033). Released messages go back to
-- queued and the gateway's sweep sends them; refused ones are rejected (charged at acceptance, refunds are manual).
-- The caller writes the audit entry in the same transaction (products/messaging/messaging releaseHeldMessage).
create or replace function messaging.decide_held(p_id bigint, p_release boolean) returns boolean
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare n int;
begin
  if not app.is_platform() then
    raise exception 'decide_held is for the super admin' using errcode = 'insufficient_privilege';
  end if;
  update messaging.messages
     set status = case when p_release then 'queued' else 'rejected' end,
         error_code = case when p_release then error_code else 'held_refused' end,
         done_at = case when p_release then null else now() end
   where id = p_id and status = 'held';
  get diagnostics n = row_count;
  return n = 1;
end $$;
revoke all on function messaging.decide_held(bigint, boolean) from public;
grant execute on function messaging.decide_held(bigint, boolean) to proveandlaunch_app;

-- Unfinished messages, oldest first (paged by id): to rebuild the queue after a restart, and for the sweep that
-- picks up released messages and saves whose answer was lost (accepted before p_before). Held messages are not
-- open: they wait for the super admin.
create or replace function messaging.gw_open(p_after bigint, p_limit int, p_before timestamptz default null)
returns table (id bigint, ref text, tenant_id uuid, door text, login_id uuid, api_key_id uuid, customer_ref text, sender text, msisdn bigint,
               country text, network text, class text, parts smallint, encoding text, status text, wants_receipt boolean,
               accepted_at timestamptz, release_at timestamptz, expires_at timestamptz, text_enc text, campaign_id uuid)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select m.id, m.ref, m.tenant_id, m.door, m.login_id, m.api_key_id, m.customer_ref, m.sender, m.msisdn, m.country, m.network, m.class,
         m.parts, m.encoding, m.status, m.wants_receipt, m.accepted_at, m.release_at, m.expires_at, t.text_enc, m.campaign_id
  from messaging.messages m left join messaging.message_texts t on t.message_id = m.id
  where m.status in ('scheduled','queued','submitting') and m.id > coalesce(p_after, 0)
    and m.accepted_at < coalesce(p_before, 'infinity')
  order by m.id limit least(greatest(p_limit, 1), 5000)
$$;

/*
 * Records progress for a batch of messages: [{id, status, partner_id?, partner_ref?, cost_milli_minor?, cost_currency?,
 * error_code?}]. Only forward moves are applied (a late "submitted" never overwrites "delivered"). Returns rows changed.
 */
create or replace function messaging.gw_mark(p_updates jsonb) returns int
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare it jsonb; n int := 0; c int;
begin
  if jsonb_typeof(p_updates) <> 'array' or jsonb_array_length(p_updates) > 5000 then raise exception 'gw_mark: bad batch'; end if;
  for it in select value from jsonb_array_elements(p_updates) loop
    -- Refuse, don't ignore, a status we don't know (finding S-030): a typo in the gateway must show up in its logs.
    -- Held, scheduled and queued are set only on saving or by the super admin (decide_held), never by the gateway.
    if messaging.status_rank(it->>'status') = 0 or it->>'status' in ('scheduled','held','queued') then raise exception 'gw_mark: bad status'; end if;
    if it ? 'partner_id' and not exists (select 1 from messaging.partners p where p.id = (it->>'partner_id')::uuid and p.status <> 'paused') then
      raise exception 'gw_mark: unknown or paused partner';
    end if;
    update messaging.messages m set
      status = it->>'status',
      error_code = coalesce(left(it->>'error_code', 40), m.error_code),
      submitted_at = case when it->>'status' in ('submitting','submitted') then coalesce(m.submitted_at, now()) else m.submitted_at end,
      done_at = case when it->>'status' in ('delivered','failed','expired','rejected','unknown','cancelled') then now() else m.done_at end
    where m.id = (it->>'id')::bigint
      and messaging.status_rank(it->>'status') > messaging.status_rank(m.status);
    get diagnostics c = row_count;
    n := n + c;
    -- The route moves only while the message is still open: a re-send recorded after the first partner's final answer
    -- must not credit the second partner with it (finding S-113).
    if it ? 'partner_id' and (c > 0 or exists (select 1 from messaging.messages m where m.id = (it->>'id')::bigint
                                                 and m.status in ('scheduled','queued','submitting','submitted','held'))) then
      insert into messaging.message_routes(message_id, partner_id, partner_ref, cost_milli_minor, cost_currency)
      values ((it->>'id')::bigint, (it->>'partner_id')::uuid, it->>'partner_ref', (it->>'cost_milli_minor')::bigint, it->>'cost_currency')
      on conflict (message_id) do update set partner_id = excluded.partner_id,
        -- A partner's reference is frozen once set; it changes only when the message moves to another partner.
        partner_ref = case when excluded.partner_id <> messaging.message_routes.partner_id then excluded.partner_ref
                           else coalesce(messaging.message_routes.partner_ref, excluded.partner_ref) end,
        -- A new partner brings its own cost and currency (or none): never one partner's cost in another's currency (S-112).
        -- Amount and currency always move together, so an amount is never labelled with another partner's currency
        -- (finding S-112): a new partner brings both (or neither); the same partner keeps both unless it sends an amount.
        cost_milli_minor = case when excluded.partner_id <> messaging.message_routes.partner_id or excluded.cost_milli_minor is not null
                                then excluded.cost_milli_minor else messaging.message_routes.cost_milli_minor end,
        cost_currency = case when excluded.partner_id <> messaging.message_routes.partner_id or excluded.cost_milli_minor is not null
                             then excluded.cost_currency else messaging.message_routes.cost_currency end,
        attempts = least(messaging.message_routes.attempts + case when excluded.partner_id <> messaging.message_routes.partner_id then 1 else 0 end, 5),
        updated_at = now();
    end if;
  end loop;
  return n;
end $$;

-- How far along a status is. Finished states share the top rank, so one final answer is never replaced by another.
create or replace function messaging.status_rank(s text) returns int
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case s when 'held' then 1 when 'scheduled' then 1 when 'queued' then 2 when 'submitting' then 3 when 'submitted' then 4
                when 'unknown' then 5 when 'delivered' then 9 when 'failed' then 9 when 'expired' then 9
                when 'rejected' then 9 when 'cancelled' then 9 else 0 end
$$;
revoke all on function messaging.status_rank(text) from public;

-- A partner's delivery report: finds the message by the partner's own id and moves it on. Returns what the gateway
-- needs to pass the report to the customer (null when the id is unknown, for example a report from before a restart
-- whose submit was never recorded).
create or replace function messaging.gw_report(p_partner uuid, p_partner_ref text, p_status text, p_error text)
returns table (message_id bigint, ref text, door text, login_id uuid, api_key_id uuid, status text,
               sender text, msisdn bigint, parts smallint, accepted_at timestamptz, wants_receipt boolean)
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare v_id bigint;
begin
  if p_status not in ('delivered','failed','expired','rejected','unknown') then raise exception 'gw_report: bad status'; end if;
  if p_partner_ref is null or char_length(p_partner_ref) > 65 then return; end if;
  select r.message_id into v_id from messaging.message_routes r where r.partner_id = p_partner and r.partner_ref = p_partner_ref;
  if v_id is null then
    -- A report from the partner a re-sent message first went to (message_resends). Only its "delivered" counts: the
    -- second partner is now the one whose failure or silence decides. A "delivered" still settles the message if
    -- no final answer has come yet (the person got the text).
    select s.message_id into v_id from messaging.message_resends s where s.first_partner_id = p_partner and s.first_partner_ref = p_partner_ref;
    if v_id is null or p_status <> 'delivered' then return; end if;
  end if;
  -- Only a report that moves a recent message on returns anything (finding S-051): a duplicate, a contradiction of a
  -- final answer, or a guess at an old id reveals nothing and changes nothing. 72 hours is the longest a partner may
  -- take to report (sms/design/partner-connections.md). A final answer is never replaced, re-sent or not, so a
  -- business gets exactly one final receipt and one final webhook (S-108): on a re-sent message the first final
  -- answer wins, the first partner's "delivered" or the second partner's own result.
  return query
    update messaging.messages m set status = p_status, error_code = coalesce(left(p_error, 40), m.error_code), done_at = now()
     where m.id = v_id and m.accepted_at > now() - interval '72 hours'
       and messaging.status_rank(p_status) > messaging.status_rank(m.status)
    returning m.id, m.ref, m.door, m.login_id, m.api_key_id, m.status, m.sender, m.msisdn, m.parts, m.accepted_at, m.wants_receipt;
end $$;

-- ---------- One re-send through another partner (step 8, sms/design/routing-and-failover.md, Failover) ----------

-- A transactional or one-time-code message with no report after its class's wait goes out once more through a
-- different partner. The person may get two copies: acceptable for an alert, never for marketing, so marketing is
-- never re-sent. The business is charged once (the charge was taken at acceptance); we pay both partners. A row here
-- means the message was taken for its one re-send (never a second), and keeps the first partner's reference and cost,
-- since message_routes moves to the second partner. Platform-only, like message_routes.
create table messaging.message_resends (
  message_id bigint primary key references messaging.messages(id) on delete cascade,
  first_partner_id uuid not null references messaging.partners(id),
  first_partner_ref text not null check (char_length(first_partner_ref) <= 65),
  first_cost_milli_minor bigint check (first_cost_milli_minor >= 0),
  first_cost_currency text check (first_cost_currency ~ '^[A-Z]{3}$'),
  taken_at timestamptz not null default now()
);
-- Reports from the first partner still find their message (gw_report).
create unique index message_resends_first on messaging.message_resends(first_partner_id, first_partner_ref);
alter table messaging.message_resends enable row level security;
alter table messaging.message_resends force row level security;
create policy platform_only on messaging.message_resends using ((select app.is_platform())) with check ((select app.is_platform()));
grant select on messaging.message_resends to proveandlaunch_app;
-- Finds waiting re-sends without reading every submitted message.
create index messages_resend_due on messaging.messages(submitted_at) where status = 'submitted' and class in ('otp','transactional');

/*
 * Takes up to p_limit messages due their one re-send and returns them with their text and the partner to avoid. Due:
 * OTP or transactional, still 'submitted' (no report), sent more than 2 minutes (OTP) or 10 minutes (transactional)
 * ago but less than 6 hours ago (later, a copy is no use), at least a minute left before it expires, its text still
 * kept, the first partner took it (its reference is recorded), and never taken before. Taking records the first
 * partner in message_resends in the same statement, so two callers can't take the same message (skip locked + the
 * primary key). The gateway then sends it through any other partner on its route and records that with gw_mark.
 */
-- The re-send switch and hourly cap, set by the super admin (one row). The cap bounds what we pay a second partner
-- when a partner's reports stop but it still delivers (every OTP and transactional message would go twice); the
-- scheduled check alerts when it is reached (S-110).
create table messaging.resend_settings (
  id boolean primary key default true check (id),
  enabled boolean not null default true,
  max_per_hour int not null default 500 check (max_per_hour between 0 and 100000),
  updated_by uuid,
  updated_at timestamptz not null default now()
);
insert into messaging.resend_settings default values;
alter table messaging.resend_settings enable row level security;
alter table messaging.resend_settings force row level security;
create policy platform_only on messaging.resend_settings using ((select app.is_platform())) with check ((select app.is_platform()));
grant select, update (enabled, max_per_hour, updated_by, updated_at) on messaging.resend_settings to proveandlaunch_app;

create or replace function messaging.gw_resend_due(p_limit int)
returns table (id bigint, ref text, tenant_id uuid, door text, login_id uuid, api_key_id uuid, sender text, msisdn bigint, country text,
               network text, class text, wants_receipt boolean, accepted_at timestamptz, expires_at timestamptz, text_enc text,
               first_partner_id uuid, first_partner_ref text)
language sql volatile security definer set search_path = pg_catalog, pg_temp as $$
  with cap as (
    -- Room left this hour under the cap; none when switched off.
    select case when s.enabled then greatest(s.max_per_hour - (select count(*) from messaging.message_resends r where r.taken_at > now() - interval '1 hour'), 0) else 0 end n
      from messaging.resend_settings s
  ), due as (
    select m.id from messaging.messages m
     where m.status = 'submitted' and m.class in ('otp','transactional')
       -- Campaigns are bulk sends, whatever their label: never re-sent (S-109).
       and m.door <> 'web'
       and m.submitted_at < now() - case m.class when 'otp' then interval '2 minutes' else interval '10 minutes' end
       and m.submitted_at > now() - interval '6 hours'
       and m.expires_at > now() + interval '1 minute'
       -- Not for a business that may no longer text (suspended or deleted since acceptance, S-113).
       and identity.can_text(m.tenant_id)
       and exists (select 1 from messaging.message_texts t where t.message_id = m.id)
       and not exists (select 1 from messaging.message_resends s where s.message_id = m.id)
       -- Only messages the first partner took: without its reference nothing could be re-sent, and such rows would
       -- fill every batch and hold back the rest (S-113).
       and exists (select 1 from messaging.message_routes r where r.message_id = m.id and r.partner_ref is not null)
     order by m.submitted_at
     limit least(greatest(p_limit, 1), 500, (select n from cap))
       for update of m skip locked
  ), taken as (
    insert into messaging.message_resends(message_id, first_partner_id, first_partner_ref, first_cost_milli_minor, first_cost_currency)
    select r.message_id, r.partner_id, r.partner_ref, r.cost_milli_minor, r.cost_currency
      from messaging.message_routes r join due on due.id = r.message_id
     where r.partner_ref is not null
    on conflict do nothing
    returning message_id, first_partner_id, first_partner_ref
  )
  select m.id, m.ref, m.tenant_id, m.door, m.login_id, m.api_key_id, m.sender, m.msisdn, m.country, m.network, m.class, m.wants_receipt,
         m.accepted_at, m.expires_at, t.text_enc, k.first_partner_id, k.first_partner_ref
    from taken k join messaging.messages m on m.id = k.message_id join messaging.message_texts t on t.message_id = m.id
$$;

-- Whether a taken re-send should still go, checked just before it is sent (finding S-113): a batch can take a while,
-- and in that time the first partner's report may arrive, the message may near its expiry, or the business may lose
-- the right to text. Taken but not sent is safe: the first partner's report still decides.
create or replace function messaging.gw_resend_still_due(p_id bigint) returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce((select m.status = 'submitted' and m.expires_at > now() + interval '30 seconds' and identity.can_text(m.tenant_id)
                          -- The sender rules again (finding S-136): a switch turned off since acceptance stops the re-send.
                          and messaging.sender_ok(m.tenant_id, m.country, m.sender)
                          and messaging.sender_allowed(m.tenant_id, m.country, m.network, m.class, m.sender) is null
                     from messaging.messages m where m.id = p_id), false)
$$;

-- Holds a business's waiting transactional and OTP messages (scheduled or queued, not yet claimed by the gateway) when
-- the super admin turns transactional off for it, or for one of its sender names (p_sender), so nothing accepted under
-- the old rule still goes out (finding S-136). Held messages wait for the super admin, who can release or cancel them.
-- Returns how many were held. Platform only.
create or replace function messaging.hold_transactional(p_tenant uuid, p_sender text) returns int
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare v_n int;
begin
  if not app.is_platform() then raise exception 'platform only' using errcode = 'insufficient_privilege'; end if;
  update messaging.messages set status = 'held'
   where tenant_id = p_tenant and class in ('transactional', 'otp') and status in ('scheduled', 'queued')
     and (p_sender is null or lower(sender) = lower(p_sender));
  get diagnostics v_n = row_count;
  return v_n;
end $$;
revoke all on function messaging.hold_transactional(uuid, text) from public;
grant execute on function messaging.hold_transactional(uuid, text) to proveandlaunch_app;

-- Everything the gateway caches in memory: current rate cards, routes, active partners (no credentials), content rules
-- and protected sender names. Re-read every minute and on demand.
create or replace function messaging.gw_config() returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select jsonb_build_object(
    'routes', coalesce((select jsonb_agg(jsonb_build_object('tenant', tenant_id, 'country', country, 'network', network,
        'class', class, 'partners', partner_ids, 'weights', weights)) from messaging.routes), '[]'),
    'partners', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', name, 'kind', kind, 'host', host, 'port', port,
        'tls', tls, 'system_id', system_id, 'binds', binds, 'tps', tps, 'window', window_size, 'currency', currency, 'status', status,
        'private_link', private_link, 'id_format', report_id_format,
        -- Only an automatically demoted partner gets the recovery trickle (S-105).
        'trickle', status = 'demoted' and not demoted_by_hand,
        -- Changes whenever the partner or its password changes, so the gateway rebinds with a rotated password (S-049).
        'version', (extract(epoch from updated_at) * 1000000)::bigint::text))
        from messaging.partners where status <> 'paused'), '[]'),
    'content_rules', coalesce((select jsonb_agg(jsonb_build_object('country', country, 'network', network, 'applies_to', applies_to,
        'pattern', pattern, 'action', action, 'reason', reason)) from messaging.content_rules), '[]'),
    'protected_senders', coalesce((select jsonb_agg(jsonb_build_object('sender', sender_lower, 'owner', owner_tenant_id))
        from messaging.protected_senders), '[]'),
    -- What each partner costs us now (newest started price per partner, country, network, class): recorded on each
    -- message, and the built-in fallback route's order (cheapest first).
    'partner_prices', coalesce((select jsonb_agg(jsonb_build_object('partner', partner_id, 'country', country, 'network', network,
        'class', class, 'cost', cost_milli_minor))
        from (select distinct on (partner_id, country, network, class) partner_id, country, network, class, cost_milli_minor
                from messaging.partner_prices where starts_at <= now()
               order by partner_id, country, network, class, starts_at desc) pp), '[]'))
$$;

-- One partner's encrypted credentials (encryptSecret with SMS_PARTNER_KEY, aad "sms-partner:<id>"). Decrypted only
-- inside the gateway, which holds SMS_PARTNER_KEY and never the platform's vault key (as finding S-034).
create or replace function messaging.gw_partner_secret(p_partner uuid) returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select credentials_enc from messaging.partners where id = p_partner
$$;

-- Daily: texts older than 90 days are deleted (owner's decision, 11 Dec 2026). Returns how many.
create or replace function messaging.purge_old_texts() returns int
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare n int;
begin
  delete from messaging.message_texts where created_at < now() - interval '90 days';
  get diagnostics n = row_count;
  -- Idempotency answers are kept 24 hours (sms/design/http-api.md).
  delete from messaging.http_idempotency where created_at < now() - interval '24 hours';
  -- Posted or given-up reports are kept a week, so a business can see what reached it.
  -- Reports are kept a week (so a business can see what reached it), then deleted whatever their state: one still
  -- pending then (webhooks switched off) is long past its 24 hours (finding S-064).
  delete from messaging.webhook_deliveries where created_at < now() - interval '7 days';
  -- Campaigns (finding S-072): drafts nobody started go after 30 days; a finished campaign keeps its counts, but its
  -- number list and text go after 90 days, like message texts.
  delete from messaging.campaign_recipients r using messaging.campaigns c
   where c.id = r.campaign_id and ((c.status = 'draft' and c.created_at < now() - interval '30 days')
      or (c.status in ('done','stopped') and c.finished_at < now() - interval '90 days'));
  delete from messaging.campaigns c where c.status = 'draft' and c.created_at < now() - interval '30 days';
  update messaging.campaigns c set text_enc = '' where c.status in ('done','stopped') and c.finished_at < now() - interval '90 days' and c.text_enc <> '';
  -- Replies keep their text 90 days too and the row 2 years; one that was nobody's goes after 30 days (S-090).
  update messaging.inbound_messages i set text_enc = null where i.received_at < now() - interval '90 days' and i.text_enc is not null;
  -- Backstop for the 2-year rule (S-100): a message still here after 2 years (one that never reached a final status,
  -- so the archive skipped it) goes, 10,000 a day, with its price kept as a total so the money check still adds up.
  with old as (
    select m.id, m.tenant_id, date_trunc('month', m.accepted_at)::date mon, m.price_ucr from messaging.messages m
     where m.accepted_at < now() - interval '2 years' order by m.accepted_at, m.id limit 10000
  ), tot as (
    insert into messaging.archived_totals as t (tenant_id, month, messages, priced_ucr)
    select o.tenant_id, o.mon, count(*), sum(o.price_ucr) from old o group by o.tenant_id, o.mon
    on conflict (tenant_id, month) do update set messages = t.messages + excluded.messages, priced_ucr = t.priced_ucr + excluded.priced_ucr
  ), hooks as (delete from messaging.webhook_deliveries d using old o where d.message_id = o.id)
  delete from messaging.messages m using old o where m.id = o.id;
  delete from messaging.inbound_messages i where i.received_at < now() - interval '2 years'
     or (i.tenant_id is null and i.received_at < now() - interval '30 days' and (i.keyword is distinct from 'stop' or i.opt_out_done or i.opt_out_tenant is null));
  return n;
end $$;

-- ---------- Money check (step 8, sms/design/money.md) ----------

-- One row per day the check ran, so the scheduled job runs it once a day whichever tick gets there first.
create table messaging.money_checks (
  day date primary key,
  checked_at timestamptz not null default now(),
  businesses int not null default 0,
  mismatched int not null default 0
);
alter table messaging.money_checks enable row level security;
alter table messaging.money_checks force row level security;
create policy platform_only on messaging.money_checks using ((select app.is_platform())) with check ((select app.is_platform()));
grant select, insert, update on messaging.money_checks to proveandlaunch_app;

-- A difference the super admin looked into and settled (finding S-078): for example a hand-made charge already
-- refunded. The check subtracts these, so a settled difference stops alerting; each one is audited by the app.
create table messaging.money_settlements (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references identity.tenants(id),
  ucr bigint not null check (ucr <> 0 and abs(ucr) <= 1000000000000),
  reason text not null check (char_length(reason) between 1 and 300),
  created_by uuid not null,
  created_at timestamptz not null default now()
);
create index on messaging.money_settlements(tenant_id);
alter table messaging.money_settlements enable row level security;
alter table messaging.money_settlements force row level security;
create policy platform_only on messaging.money_settlements using ((select app.is_platform())) with check ((select app.is_platform()));
-- Insert and read only: a settlement is never edited or removed; a wrong one is undone by another.
grant select, insert on messaging.money_settlements to proveandlaunch_app;

/*
 * Businesses whose SMS money doesn't add up: the prices of all their accepted messages (µcr) must equal the whole
 * credits charged for texts times 1,000,000 plus the fraction carried (charge_carry). Charging happens in one place
 * (gw_accept), so any difference is a bug or a hand-made ledger line, and is shown to the super admin rather than fixed.
 * Platform only. Messages are kept two years; when the archive (step 8) moves old months out, their totals must be
 * added here.
 */
create or replace function messaging.sms_money_check()
returns table (tenant_id uuid, priced_ucr numeric, charged_ucr numeric, carry_ucr bigint, difference_ucr numeric)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
begin
  -- The scheduled system context only (finding S-079): it reads every business's money, which no person needs to.
  if not app.is_platform() or app.is_staff() then
    raise exception 'sms_money_check is for the scheduled check' using errcode = 'insufficient_privilege';
  end if;
  return query
  with t as (
    select m.tenant_id from messaging.messages m group by m.tenant_id
    union select c.tenant_id from messaging.charge_carry c
    union select a.tenant_id from messaging.archived_totals a
  ), x as (
    select t.tenant_id,
           -- Messages still here, plus those archived to R2 (their prices were kept as totals when they left).
           (coalesce((select sum(m.price_ucr) from messaging.messages m where m.tenant_id = t.tenant_id), 0)
            + coalesce((select sum(a.priced_ucr) from messaging.archived_totals a where a.tenant_id = t.tenant_id), 0))::numeric priced,
           billing.sms_charged_credits(t.tenant_id)::numeric * 1000000 charged,
           coalesce((select c.ucr from messaging.charge_carry c where c.tenant_id = t.tenant_id), 0) carry,
           coalesce((select sum(s.ucr) from messaging.money_settlements s where s.tenant_id = t.tenant_id), 0)::numeric settled
    from t
  )
  select x.tenant_id, x.priced, x.charged, x.carry, x.priced - (x.charged + x.carry) - x.settled from x
  where x.priced - (x.charged + x.carry) - x.settled <> 0;
end $$;
revoke all on function messaging.sms_money_check() from public;
grant execute on function messaging.sms_money_check() to proveandlaunch_app;

-- ---------- Partner health (step 8, sms/design/partner-connections.md) ----------

-- Each partner's binds as the gateway last saw them (it reports every 30 seconds). down_since is when the last bind
-- dropped, kept while it stays down, so the alert can say how long. Platform only.
create table messaging.partner_status (
  partner_id uuid primary key references messaging.partners(id) on delete cascade,
  binds int not null check (binds between 0 and 64),
  binds_up int not null check (binds_up between 0 and 64 and binds_up <= binds),
  down_since timestamptz,
  reported_at timestamptz not null default now()
);

-- Per partner, network and hour: messages sent, delivered and failed, and the delivery report delay. Rolled up by the
-- scheduled jobs from messages and message_routes (the last 3 hours each time, replacing what was there), for the
-- console and, later, automatic demotion. Platform only: a business never sees a partner.
create table messaging.partner_health (
  partner_id uuid not null references messaging.partners(id) on delete cascade,
  network text not null,
  hour timestamptz not null,
  sent int not null default 0,
  delivered int not null default 0,
  failed int not null default 0,
  -- Average seconds from sending to a delivered report, over the delivered ones.
  report_delay_s numeric(10,1),
  -- When this row was worked out, so the roll-up runs about once an hour however often the jobs tick (S-084).
  rolled_at timestamptz not null default now(),
  primary key (partner_id, network, hour)
);
do $$
declare t text;
begin
  foreach t in array array['partner_status','partner_health'] loop
    execute format('alter table messaging.%I enable row level security', t);
    execute format('alter table messaging.%I force row level security', t);
    execute format($p$create policy platform_only on messaging.%I using ((select app.is_platform())) with check ((select app.is_platform()))$p$, t);
    execute format('grant select on messaging.%I to proveandlaunch_app', t);
  end loop;
end $$;

-- The gateway's report of its partners' binds: [{partner_id, binds, binds_up}], at most 500. Unknown partners and
-- impossible counts are refused (the whole report), so a bug shows in the gateway's log.
create or replace function messaging.gw_partner_status(p_rows jsonb) returns void
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
begin
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 500 then raise exception 'gw_partner_status: bad report'; end if;
  insert into messaging.partner_status as s (partner_id, binds, binds_up, down_since, reported_at)
  -- One row per partner (a repeated id would make the upsert fail), and only partners that still exist: a partner
  -- removed while the gateway still held it must not fail the report for every other partner.
  select distinct on (r.pid) r.pid, r.binds, r.up, case when r.up = 0 then now() end, now()
  from (select (e->>'partner_id')::uuid pid, (e->>'binds')::int binds, (e->>'binds_up')::int up
          from jsonb_array_elements(p_rows) e) r
  where exists (select 1 from messaging.partners p where p.id = r.pid)
  order by r.pid
  on conflict (partner_id) do update set binds = excluded.binds, binds_up = excluded.binds_up, reported_at = now(),
    down_since = case when excluded.binds_up = 0 then coalesce(s.down_since, now()) end;
end $$;

-- What needs a person now, for the scheduled check only:
--   'down'       an active partner reported with no connection up for over a minute (since = when it went down);
--   'unreported' an active partner, unchanged for 5 minutes, that the gateway isn't reporting while it reports others
--                (since = its last report, or null if never) (S-083);
--   'silent'     active partners but no report for over 2 minutes, or none ever (since = the last report, or null).
create or replace function messaging.partner_problems()
returns table (kind text, partner_id uuid, partner_name text, since timestamptz)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v_last timestamptz := (select max(reported_at) from messaging.partner_status);
begin
  if not (select app.is_platform()) or (select app.is_staff()) then
    raise exception 'partner_problems is for the scheduled check' using errcode = 'insufficient_privilege';
  end if;
  if not exists (select 1 from messaging.partners p where p.status = 'active') then return; end if;
  if v_last is null or v_last < now() - interval '2 minutes' then
    return query select 'silent'::text, null::uuid, null::text, v_last;
    return;
  end if;
  return query
  select 'down'::text, p.id, p.name, s.down_since from messaging.partner_status s join messaging.partners p on p.id = s.partner_id
   where p.status = 'active' and s.down_since < now() - interval '1 minute' and s.reported_at > now() - interval '2 minutes'
  union all
  select 'unreported'::text, p.id, p.name, s.reported_at from messaging.partners p
    left join messaging.partner_status s on s.partner_id = p.id
   where p.status = 'active' and greatest(p.created_at, p.updated_at) < now() - interval '5 minutes'
     and (s.partner_id is null or s.reported_at < now() - interval '2 minutes');
end $$;

-- Rebuilds partner_health for the last 3 hours (a report can arrive up to hours after sending), for the scheduled
-- check only. Recomputed, not added to, so running it twice never counts twice.
create or replace function messaging.roll_partner_health() returns int
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare n int; v_from timestamptz := date_trunc('hour', now(), 'UTC') - interval '2 hours';
begin
  if not (select app.is_platform()) or (select app.is_staff()) then
    raise exception 'roll_partner_health is for the scheduled check' using errcode = 'insufficient_privilege';
  end if;
  -- One run at a time (two overlapping ticks would clash on the primary key), and about once an hour (S-084).
  if not pg_try_advisory_xact_lock(hashtext('messaging.roll_partner_health')) then return -1; end if;
  if exists (select 1 from messaging.partner_health where rolled_at > now() - interval '55 minutes') then return -1; end if;
  delete from messaging.partner_health where hour >= v_from;
  -- Hours in UTC whatever the session's time zone. Only messages the partner took count against it: those with its
  -- message reference (partner_ref). A partner that refused a submit passed the message on (failover) and never had
  -- it, so the next partner's result is the next partner's own; a message every partner refused counts against
  -- nobody (S-084). 'rejected' is our own or the number's refusal, never a partner's delivery result.
  -- A re-sent message counts as a failure against the partner that went quiet on it, and not at all against the
  -- second partner (it got a message already late, and the "delivered" may have been the first partner's), so the
  -- quiet partner's silence stays in its own figures and demotion can't fall on the healthy backup (S-111).
  insert into messaging.partner_health(partner_id, network, hour, sent, delivered, failed, report_delay_s)
  select x.partner_id, x.network, x.hour, count(*),
         count(*) filter (where x.status = 'delivered'),
         count(*) filter (where x.status in ('failed','expired','unknown')),
         round(avg(x.delay) filter (where x.status = 'delivered'), 1)
  from (
    select r.partner_id, m.network, date_trunc('hour', m.submitted_at, 'UTC') as hour, m.status,
           extract(epoch from m.done_at - m.submitted_at) as delay
      from messaging.message_routes r join messaging.messages m on m.id = r.message_id
     where m.submitted_at >= v_from and r.partner_ref is not null
       and not exists (select 1 from messaging.message_resends s where s.message_id = m.id)
    union all
    select s.first_partner_id, m.network, date_trunc('hour', m.submitted_at, 'UTC'), 'failed', null
      from messaging.message_resends s join messaging.messages m on m.id = s.message_id
     where m.submitted_at >= v_from
  ) x
  group by 1, 2, 3;
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function messaging.partner_problems(), messaging.roll_partner_health() from public;
grant execute on function messaging.partner_problems(), messaging.roll_partner_health() to proveandlaunch_app;

-- ---------- Automatic demotion of weak partners (step 8, sms/design/routing-and-failover.md) ----------

-- The quality bar, set by the super admin. One row. A partner whose delivered share of answered messages (delivered
-- ÷ delivered + failed, from partner_health) over the last window_hours is below bar_pct, on at least min_answered
-- messages, is demoted: moved after every healthy partner on each route (the gateway still sends it a small share
-- of marketing traffic, so recovery shows). min_answered keeps a quiet partner's few failures from demoting it.
create table messaging.demotion_settings (
  id boolean primary key default true check (id),
  enabled boolean not null default true,
  bar_pct int not null default 80 check (bar_pct between 1 and 99),
  min_answered int not null default 200 check (min_answered between 20 and 1000000),
  window_hours int not null default 3 check (window_hours between 1 and 24),
  updated_by uuid,
  updated_at timestamptz not null default now()
);
insert into messaging.demotion_settings default values;
alter table messaging.demotion_settings enable row level security;
alter table messaging.demotion_settings force row level security;
create policy platform_only on messaging.demotion_settings using ((select app.is_platform())) with check ((select app.is_platform()));
grant select, update (enabled, bar_pct, min_answered, window_hours, updated_by, updated_at) on messaging.demotion_settings to proveandlaunch_app;

-- Demotes at most one active partner per run and names demoted ones that are back above the bar (never restored
-- automatically: the super admin restores, design "Recovery trickle"). Run by the scheduled check right after the
-- hourly roll-up, in the same transaction. Each partner is judged against its peers on the same networks, never
-- against a pool it is part of (S-103):
--   * its own figures: delivered ÷ answered per network over the window (hours wholly after a restore only);
--   * its peers' figures: every other active partner on those networks, weighted to the partner's own network mix,
--     so a network having a bad day lowers both alike.
-- It is demoted only when it is below the bar, at least 15 points below its peers, and the peers are at or above the
-- bar on enough messages to judge. If the peers are below the bar too, that points at a network or our own side:
-- 'all_low', nobody demoted. Traffic every partner fails (a business sending to dead numbers) lowers whichever
-- partner carries it, so: one demotion an hour at most, and never the last healthy partner on any route it is on, so
-- such a flood can't walk down a route demoting each partner in turn (S-102). Returns one row per change or notice:
--   demoted / recovered / all_low (partner = the one that looked weak).
create or replace function messaging.demote_weak_partners()
returns table (action text, partner_id uuid, partner_name text, delivered_pct numeric, answered bigint, demoted_at timestamptz)
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare st messaging.demotion_settings; v_from timestamptz; v_to timestamptz; c record; v_done boolean := false;
        t record; v_a bigint; v_d bigint;
begin
  if not (select app.is_platform()) or (select app.is_staff()) then
    raise exception 'demote_weak_partners is for the scheduled check' using errcode = 'insufficient_privilege';
  end if;
  select * into st from messaging.demotion_settings;
  if not found or not st.enabled then return; end if;
  -- Whole UTC hours only: the current hour is still filling.
  v_to := date_trunc('hour', now(), 'UTC');
  v_from := v_to - make_interval(hours => st.window_hours);
  for c in
    with f as (   -- each usable partner's answered and delivered per network in the window
      select h.partner_id pid, p.status, h.network, sum(h.delivered) d, sum(h.delivered + h.failed) a
        from messaging.partner_health h join messaging.partners p on p.id = h.partner_id
       where h.hour >= v_from and h.hour < v_to and p.status <> 'paused'
         and (p.restored_at is null or h.hour >= date_trunc('hour', p.restored_at, 'UTC') + interval '1 hour')
       group by 1, 2, 3
    ), peer as (  -- per candidate and network: the other active partners' delivered share there
      select x.pid, x.network, x.a, x.d,
             (select sum(o.d) from f o where o.network = x.network and o.pid <> x.pid and o.status = 'active') pd,
             (select sum(o.a) from f o where o.network = x.network and o.pid <> x.pid and o.status = 'active') pa
        from f x where x.status = 'active'
    )
    select pr.pid, p.name, sum(pr.a) a, round(100.0 * sum(pr.d) / nullif(sum(pr.a), 0), 1) own,
           -- Peers' share on each network, weighted by how much this partner sent there; networks with no peers left out.
           round(100.0 * sum(pr.a * pr.pd / nullif(pr.pa, 0)) filter (where pr.pa > 0) / nullif(sum(pr.a) filter (where pr.pa > 0), 0), 1) peers,
           coalesce(sum(pr.pa), 0) peer_a
      from peer pr join messaging.partners p on p.id = pr.pid
     group by pr.pid, p.name
    having sum(pr.a) >= st.min_answered and 100.0 * sum(pr.d) / nullif(sum(pr.a), 0) < st.bar_pct
     order by 4 asc
  loop
    -- Too few peer messages to compare with (a partner alone on its networks): left alone.
    if c.peers is null or c.peer_a < st.min_answered then continue; end if;
    if c.peers < st.bar_pct then
      return query select 'all_low'::text, c.pid, c.name, c.own, c.a::bigint, null::timestamptz;
      continue;
    end if;
    if v_done or c.own > c.peers - 15 then continue; end if;
    -- One business's numbers must not decide for everyone (finding S-102): a business can send to dead numbers, or
    -- with an expiry it knows will lapse, and those failures land on the partner. The partner is judged again
    -- without the business with the most failures on it; demoted only if it is still weak on everyone else's
    -- messages, with enough of them to judge. Otherwise a notice, so the super admin can look at that business.
    select m.tenant_id, count(*) a, count(*) filter (where m.status = 'delivered') d,
           count(*) filter (where m.status <> 'delivered') f
      into t
      from messaging.message_routes r join messaging.messages m on m.id = r.message_id
     where r.partner_id = c.pid and r.partner_ref is not null
       and m.submitted_at >= v_from and m.submitted_at < v_to
       and m.status in ('delivered','failed','expired','unknown')
       and not exists (select 1 from messaging.message_resends s where s.message_id = m.id)
     group by m.tenant_id order by 4 desc, 2 desc limit 1;
    if t.tenant_id is not null then
      select count(*), count(*) filter (where m.status = 'delivered') into v_a, v_d
        from messaging.message_routes r join messaging.messages m on m.id = r.message_id
       where r.partner_id = c.pid and r.partner_ref is not null
         and m.submitted_at >= v_from and m.submitted_at < v_to
         and m.status in ('delivered','failed','expired','unknown')
         and m.tenant_id <> t.tenant_id
         and not exists (select 1 from messaging.message_resends s where s.message_id = m.id);
      if v_a < st.min_answered or 100.0 * v_d / nullif(v_a, 0) >= st.bar_pct or 100.0 * v_d / nullif(v_a, 0) > c.peers - 15 then
        return query select 'one_business'::text, c.pid, c.name, c.own, c.a::bigint, null::timestamptz;
        continue;
      end if;
    end if;
    -- Never the last healthy partner on a route (any business's or the platform's).
    if exists (select 1 from messaging.routes r where c.pid = any(r.partner_ids)
                and not exists (select 1 from messaging.partners o where o.id = any(r.partner_ids) and o.id <> c.pid and o.status = 'active')) then
      continue;
    end if;
    update messaging.partners p set status = 'demoted', demoted_at = now(), demoted_by_hand = false where p.id = c.pid and p.status = 'active';
    if found then
      v_done := true;
      return query select 'demoted'::text, c.pid, c.name, c.own, c.a::bigint, (select p.demoted_at from messaging.partners p where p.id = c.pid);
    end if;
  end loop;
  return query
  select 'recovered'::text, p.id, p.name, round(100.0 * sum(h.delivered) / nullif(sum(h.delivered + h.failed), 0), 1),
         sum(h.delivered + h.failed)::bigint, p.demoted_at
    from messaging.partners p join messaging.partner_health h on h.partner_id = p.id
   where p.status = 'demoted' and p.demoted_at is not null
     and h.hour = v_to - interval '1 hour' and h.hour > p.demoted_at
   group by p.id, p.name, p.demoted_at
  having sum(h.delivered + h.failed) >= greatest(st.min_answered / 10, 20)
     and 100.0 * sum(h.delivered) / nullif(sum(h.delivered + h.failed), 0) >= st.bar_pct;
end $$;
revoke all on function messaging.demote_weak_partners() from public;
grant execute on function messaging.demote_weak_partners() to proveandlaunch_app;

-- ---------- Inbound messages (replies, MO; step 8, sms/design/partner-connections.md) ----------

-- Numbers and short codes phones can reply to. tenant_id set = held by one business (every reply is theirs); null =
-- shared: a reply goes to a business only when exactly one business texted that phone from it within 72 hours
-- (finding S-088). partner_ids: the partners that carry the number; a reply about it from any other partner is
-- treated as unmatched (S-087). Platform-managed; a business reads only its own numbers.
create table messaging.reply_numbers (
  number text primary key check (number ~ '^[0-9]{3,15}$'),
  country text not null check (country ~ '^[A-Z]{2}$'),
  tenant_id uuid references identity.tenants(id),
  partner_ids uuid[] not null check (cardinality(partner_ids) between 1 and 20),
  note text check (char_length(note) <= 200),
  created_at timestamptz not null default now(),
  -- When it last moved to another business: replies to it stay unmatched for 72 hours after (S-089).
  moved_at timestamptz
);
create index on messaging.reply_numbers(tenant_id) where tenant_id is not null;
alter table messaging.reply_numbers enable row level security;
alter table messaging.reply_numbers force row level security;
create policy read_own on messaging.reply_numbers for select using (tenant_id = (select app.current_tenant()) or (select app.is_platform()));
create policy platform_write on messaging.reply_numbers for all using ((select app.is_platform())) with check ((select app.is_platform()));
grant select, insert, update, delete on messaging.reply_numbers to proveandlaunch_app;

-- Whether people can text back in a country, and to what (owner, 13 Dec 2026): networks don't carry replies to a
-- sender name (letters), only to a short code or a phone number, and countries differ. The super admin sets it per
-- country; no row = no replies. stop_help: we answer STOP and HELP automatically there (the confirmation texts are
-- an open owner question, finding S-092). A STOP that does arrive is always honoured, whatever is set here.
create table messaging.country_replies (
  country text primary key check (country ~ '^[A-Z]{2}$'),
  replies boolean not null default false,
  shortcode boolean not null default false,      -- 3 to 8 digits
  long_number boolean not null default false,    -- 9 to 15 digits, a phone number
  stop_help boolean not null default false,
  note text check (char_length(note) <= 300),
  updated_by uuid,
  updated_at timestamptz not null default now(),
  check (not replies or shortcode or long_number),
  check (replies or not (shortcode or long_number or stop_help))
);
alter table messaging.country_replies enable row level security;
alter table messaging.country_replies force row level security;
create policy platform_only on messaging.country_replies using ((select app.is_platform())) with check ((select app.is_platform()));
grant select, insert, update on messaging.country_replies to proveandlaunch_app;

-- What kind of sender a name is, for the reply rule: a short code, a phone number, or letters (a sender name).
create or replace function messaging.sender_kind(p_sender text) returns text
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case when p_sender ~ '^[0-9]{3,8}$' then 'shortcode' when p_sender ~ '^\+?[0-9]{9,15}$' then 'long_number' else 'name' end
$$;

-- Whether a reply to a message from p_sender in p_country can reach the caller's business, for the composer's
-- "Reply STOP" line: 'yes', or why not ('country' no replies there, 'sender' a sender name or a kind the country
-- doesn't carry, 'number' no reply number of the business's or shared). Reveals no partner or route.
create or replace function messaging.my_reply_option(p_country text, p_sender text) returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select case
    when not coalesce((select c.replies from messaging.country_replies c where c.country = p_country), false) then 'country'
    -- Only for the business's own approved senders, so it can't be used to find shared numbers (finding S-146).
    when not messaging.sender_ok(app.current_tenant(), p_country, p_sender) or messaging.sender_kind(p_sender) = 'name'
      or not coalesce((select case messaging.sender_kind(p_sender) when 'shortcode' then c.shortcode else c.long_number end
                       from messaging.country_replies c where c.country = p_country), false) then 'sender'
    -- A number moved in the last 72 hours shows nobody its replies yet (S-089), so it doesn't count (S-145).
    when not exists (select 1 from messaging.reply_numbers r where r.number = ltrim(p_sender, '+') and r.country = p_country
                       and (r.tenant_id = app.current_tenant() or r.tenant_id is null)
                       and (r.moved_at is null or r.moved_at < now() - interval '72 hours')) then 'number'
    else 'yes' end
  where app.current_tenant() is not null
$$;
revoke all on function messaging.my_reply_option(text, text) from public;
grant execute on function messaging.my_reply_option(text, text) to proveandlaunch_app;

-- sender_ok again, now that reply_numbers exists: a reply number another business holds can't be sent from, or
-- that business would get the other's customers' replies (S-089).
create or replace function messaging.sender_ok(p_tenant uuid, p_country text, p_sender text) returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from messaging.sender_ids s where s.tenant_id = p_tenant and s.country = p_country
                   and s.status = 'approved' and lower(s.sender) = lower(p_sender))
     and not exists (select 1 from messaging.protected_senders p where p.sender_lower = lower(p_sender)
                   and p.owner_tenant_id is distinct from p_tenant)
     and not exists (select 1 from messaging.reply_numbers r where r.number = p_sender
                   and r.tenant_id is not null and r.tenant_id is distinct from p_tenant)
$$;
revoke all on function messaging.sender_ok(uuid, text, text) from public;

-- Replies from phones. Business content like messages: the business reads its own, staff only in a support session.
-- The text is sealed with the business's key (SMS_TEXT_KEY, ref "inbound:<id>") and kept 90 days; the row 2 years.
-- A reply that isn't one business's (unmatched, ambiguous, or from a partner not carrying the number) keeps no text and
-- goes after 30 days; it is counted for the super admin, not shown to staff (there is no business to open a support
-- session for). keyword is STOP, START or HELP when the whole reply is that word. opt_out_tenant: the business a STOP
-- is recorded as on the shared opt-out list (the matched one, or for an ambiguous reply the newest sender), set only
-- for a STOP from a partner that carries the number (S-087, S-088).
create table messaging.inbound_messages (
  id bigint generated always as identity primary key,
  tenant_id uuid references identity.tenants(id),
  partner_id uuid references messaging.partners(id) on delete set null,
  to_number text not null check (to_number ~ '^[0-9]{3,15}$'),
  msisdn bigint not null check (msisdn between 1000000 and 999999999999999),
  text_enc text check (text_enc like 'v1.%' and char_length(text_enc) <= 8000),
  keyword text check (keyword in ('stop','start','help')),
  matched_by text not null check (matched_by in ('number','last_sent','none','ambiguous','wrong_partner')),
  reply_to bigint references messaging.messages(id) on delete set null,
  opt_out_tenant uuid references identity.tenants(id),
  opt_out_done boolean not null default false,
  -- The gateway's keyed fingerprint of partner, numbers and text: a partner's resend within 10 minutes is the same
  -- reply, not a second one (S-091). Keyed, so it says nothing about the text.
  dedupe text not null check (dedupe ~ '^[0-9a-f]{64}$'),
  received_at timestamptz not null default now(),
  check ((tenant_id is null) = (matched_by in ('none','ambiguous','wrong_partner'))),
  check (tenant_id is not null or text_enc is null)
);
create index on messaging.inbound_messages(tenant_id, received_at desc);
create index inbound_stop_due on messaging.inbound_messages(id) where keyword = 'stop' and not opt_out_done and opt_out_tenant is not null;
create index on messaging.inbound_messages(reply_to) where reply_to is not null;
create index on messaging.inbound_messages(received_at);
create index on messaging.inbound_messages(dedupe, received_at desc);
create index on messaging.inbound_messages(partner_id, received_at) where tenant_id is null;
alter table messaging.inbound_messages enable row level security;
alter table messaging.inbound_messages force row level security;
create policy tenant_isolation on messaging.inbound_messages
  using ((select app.is_platform()) or tenant_id = (select app.current_tenant()))
  with check ((select app.is_platform()) or tenant_id = (select app.current_tenant()));
create policy support_gate on messaging.inbound_messages as restrictive for all to public
  using (not (select app.is_staff()) or app.support_open(tenant_id)) with check (not (select app.is_staff()));
-- Read-only for the app; the STOP job marks its work through messaging.reply_opt_outs_done().
grant select on messaging.inbound_messages to proveandlaunch_app;
-- Finding who texted a phone from a numeric sender (reply numbers are numeric), for shared numbers. Partial, so the
-- usual alphanumeric sends don't pay for it (S-093).
create index messages_numeric_sender on messaging.messages(msisdn, sender, accepted_at desc) where sender ~ '^[0-9]+$';

/*
 * Stores one reply from a partner and says whose it is. p_from is the phone as the partner gave it, digits only; a
 * national number (leading 0) is made international with the reply number's country (Nigeria: 234). Matching: a
 * number one business holds (not moved in the last 72 hours); for a shared number, the one business that texted
 * this phone from it within 72 hours (more than one: ambiguous, nobody's). Only a partner that carries the number
 * can match a reply or file a STOP (S-087). The same reply again within 10 minutes (same dedupe) returns the first
 * row. At most 10,000 unmatched replies per partner a day are kept (S-090); past that it returns no row.
 * Returns the id, the business (null when nobody's) and whether the text should be sealed and saved.
 */
create or replace function messaging.gw_inbound(p_partner uuid, p_to text, p_from text, p_keyword text, p_dedupe text)
returns table (id bigint, tenant_id uuid, wants_text boolean)
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare v_num messaging.reply_numbers%rowtype; v_msisdn bigint; v_tenant uuid; v_msg bigint; v_by text := 'none';
        v_stop uuid; v_n int; v_found boolean; v_id bigint; v_from text := p_from;
begin
  if p_partner is null or not exists (select 1 from messaging.partners p where p.id = p_partner and p.status <> 'paused') then
    raise exception 'gw_inbound: unknown partner';
  end if;
  if p_to is null or p_to !~ '^[0-9]{3,15}$' or v_from is null or v_from !~ '^[0-9]{6,15}$' then raise exception 'gw_inbound: bad address'; end if;
  if p_keyword is not null and p_keyword not in ('stop','start','help') then raise exception 'gw_inbound: bad keyword'; end if;
  if p_dedupe is null or p_dedupe !~ '^[0-9a-f]{64}$' then raise exception 'gw_inbound: bad dedupe'; end if;
  -- A resend of the same reply.
  select i.id, i.tenant_id into v_id, v_tenant from messaging.inbound_messages i
   where i.dedupe = p_dedupe and i.received_at > now() - interval '10 minutes' order by i.received_at desc limit 1;
  if v_id is not null then return query select v_id, v_tenant, false; return; end if;

  select * into v_num from messaging.reply_numbers n where n.number = p_to;
  v_found := found;
  if v_from like '0%' then
    if v_found and v_num.country = 'NG' then v_from := '234' || substr(v_from, 2); else raise exception 'gw_inbound: bad address'; end if;
  end if;
  if char_length(v_from) < 7 then raise exception 'gw_inbound: bad address'; end if;
  v_msisdn := v_from::bigint;

  if v_found and not (p_partner = any(v_num.partner_ids)) then
    v_by := 'wrong_partner';
  elsif v_found and v_num.tenant_id is not null then
    if v_num.moved_at is null or v_num.moved_at < now() - interval '72 hours' then
      v_tenant := v_num.tenant_id; v_by := 'number'; v_stop := v_tenant;
      select m.id into v_msg from messaging.messages m
       where m.tenant_id = v_tenant and m.msisdn = v_msisdn and m.sender = p_to and m.accepted_at > now() - interval '72 hours'
       order by m.accepted_at desc limit 1;
    end if;
  elsif v_found then
    select count(distinct m.tenant_id), (array_agg(m.tenant_id order by m.accepted_at desc))[1], (array_agg(m.id order by m.accepted_at desc))[1]
      into v_n, v_stop, v_msg
      from messaging.messages m
     where m.msisdn = v_msisdn and m.sender = p_to and m.accepted_at > now() - interval '72 hours';
    if v_n = 1 then v_tenant := v_stop; v_by := 'last_sent';
    elsif v_n > 1 then v_by := 'ambiguous'; v_msg := null;
    else v_stop := null; v_msg := null; end if;
  end if;

  -- A STOP is honoured even when the reply can't be shown to a business (a shared number nobody texted that phone from
  -- in 72 hours, or a number moved in the last 72 hours): it goes on the opt-out list of the business that last texted
  -- that phone from the number in 90 days, or the number's holder (finding S-145). Consent is never lost to matching.
  if p_keyword = 'stop' and v_stop is null and v_found and p_partner = any(v_num.partner_ids) then
    select m.tenant_id into v_stop from messaging.messages m
     where m.msisdn = v_msisdn and m.sender = p_to and m.accepted_at > now() - interval '90 days'
     order by m.accepted_at desc limit 1;
    v_stop := coalesce(v_stop, v_num.tenant_id);
  end if;

  if v_tenant is null then
    if (select count(*) from (select 1 from messaging.inbound_messages i where i.partner_id = p_partner and i.tenant_id is null
          and i.received_at > now() - interval '1 day' limit 10000) x) >= 10000 then return; end if;
  end if;
  return query
    insert into messaging.inbound_messages as i (tenant_id, partner_id, to_number, msisdn, keyword, matched_by, reply_to, opt_out_tenant, dedupe)
    values (v_tenant, p_partner, p_to, v_msisdn, p_keyword, v_by, v_msg, case when p_keyword = 'stop' then v_stop end, p_dedupe)
    returning i.id, i.tenant_id, i.tenant_id is not null;
end $$;

-- The reply's sealed text, once, within 5 minutes of it arriving, and only for a matched reply.
create or replace function messaging.gw_inbound_text(p_id bigint, p_text_enc text) returns boolean
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare n int;
begin
  update messaging.inbound_messages i set text_enc = p_text_enc
   where i.id = p_id and i.tenant_id is not null and i.text_enc is null and i.received_at > now() - interval '5 minutes';
  get diagnostics n = row_count;
  return n > 0;
end $$;

-- STOP replies whose opt-out the app hasn't recorded yet (scheduled job, system context only), oldest first, up to
-- 500, with the business each is recorded as.
create or replace function messaging.reply_opt_outs_due()
returns table (id bigint, tenant_id uuid, msisdn bigint, received_at timestamptz)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not (select app.is_platform()) or (select app.is_staff()) then
    raise exception 'reply_opt_outs_due is for the scheduled job' using errcode = 'insufficient_privilege';
  end if;
  return query select i.id, i.opt_out_tenant, i.msisdn, i.received_at from messaging.inbound_messages i
   where i.keyword = 'stop' and not i.opt_out_done and i.opt_out_tenant is not null order by i.id limit 500;
end $$;

-- Marks those recorded, for the business whose context the job is in (it records each opt-out as that business).
create or replace function messaging.reply_opt_outs_done(p_ids bigint[]) returns int
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare n int;
begin
  -- "is distinct from": a context with no user must be refused too (S-092).
  if (select app.current_tenant()) is null
     or (select app.current_user_id()) is distinct from '00000000-0000-0000-0000-000000000000'::uuid then
    raise exception 'reply_opt_outs_done is for the scheduled job' using errcode = 'insufficient_privilege';
  end if;
  update messaging.inbound_messages i set opt_out_done = true
   where i.id = any(p_ids[1:500]) and i.opt_out_tenant = (select app.current_tenant()) and i.keyword = 'stop';
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function messaging.reply_opt_outs_due(), messaging.reply_opt_outs_done(bigint[]) from public;
grant execute on function messaging.reply_opt_outs_due(), messaging.reply_opt_outs_done(bigint[]) to proveandlaunch_app;

-- ---------- Archive of old messages to R2 (step 8, sms/design/data-model.md, Retention and size) ----------

-- Each export: one month's finished messages written to one R2 object (key, unique per export so nothing is ever
-- overwritten, finding S-094). exported = written and recorded, waiting for the upload to be checked; removed = those
-- rows left the database. sha256 is of the uncompressed NDJSON. key_version names the passphrase that encrypted it, so
-- an old archive can still be opened after the passphrase is rotated (S-099). Platform only, no message content.
create table messaging.archive_exports (
  id bigint generated always as identity primary key,
  month date not null check (extract(day from month) = 1),
  state text not null check (state in ('exported','removed','abandoned')),
  rows bigint not null check (rows >= 0),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  r2_key text not null unique check (r2_key ~ '^sms-archive/[0-9]{4}-[0-9]{2}-[0-9]{1,18}-[0-9a-f]{12}\.ndjson\.gz\.gpg$'),
  key_version int not null check (key_version between 1 and 1000),
  removed bigint not null default 0 check (removed >= 0),
  exported_at timestamptz not null default now(),
  finished_at timestamptz
);
-- At most one export waits at a time, so a stuck one is noticed rather than piling up (S-096).
create unique index archive_one_waiting on messaging.archive_exports((true)) where state = 'exported';
alter table messaging.archive_exports enable row level security;
alter table messaging.archive_exports force row level security;
create policy platform_only on messaging.archive_exports using ((select app.is_platform())) with check ((select app.is_platform()));
grant select on messaging.archive_exports to proveandlaunch_app;

-- Exactly which messages an export holds, with the status each had then: removal deletes only these, and only those
-- still unchanged, so a row that differs from its archived copy never leaves (S-095). Emptied when the export ends.
create table messaging.archive_export_ids (
  export_id bigint not null references messaging.archive_exports(id) on delete cascade,
  message_id bigint not null,
  status text not null,
  primary key (export_id, message_id)
);
alter table messaging.archive_export_ids enable row level security;
alter table messaging.archive_export_ids force row level security;
create policy platform_only on messaging.archive_export_ids using ((select app.is_platform())) with check ((select app.is_platform()));
-- Read-only for the app, behind the platform-only policy (ids and statuses, no message content), like archive_exports.
grant select on messaging.archive_export_ids to proveandlaunch_app;

-- What each business was priced for messages that have left the database, per month, so the daily money check
-- still adds up after an archive (charges stay in the ledger; prices left with the rows). Written only as rows are
-- removed, in the same transaction, so nothing is counted twice or lost.
create table messaging.archived_totals (
  tenant_id uuid not null references identity.tenants(id),
  month date not null,
  messages bigint not null check (messages >= 0),
  priced_ucr numeric not null check (priced_ucr >= 0),
  primary key (tenant_id, month)
);
alter table messaging.archived_totals enable row level security;
alter table messaging.archived_totals force row level security;
create policy tenant_isolation on messaging.archived_totals
  using ((select app.is_platform()) or tenant_id = (select app.current_tenant()))
  with check ((select app.is_platform()));
grant select on messaging.archived_totals to proveandlaunch_app;
-- Paging a month in order (export) without re-reading it for every batch (S-097).
create index messages_accepted on messaging.messages(accepted_at, id);

-- Who runs the archive: the owner, through the monthly job only. The functions below are revoked from everyone else.

/*
 * The oldest month with finished messages that ended more than 90 days ago, so every text in it is already gone
 * (texts are kept 90 days, owner 2026-12-11; the archive never holds a text). Null when none is due.
 */
create or replace function messaging.archive_due() returns date
language sql stable set search_path = pg_catalog, pg_temp as $$
  select date_trunc('month', m.accepted_at)::date from messaging.messages m
   where m.accepted_at < date_trunc('month', now() - interval '90 days')
     and m.status in ('delivered','failed','expired','rejected','unknown','cancelled')
   order by m.accepted_at, m.id limit 1
$$;

/*
 * Up to p_limit of a month's finished messages after (p_after_at, p_after_id), in order, each as one JSON object with
 * its route (partner, partner id, cost). No text (gone by now) and no report_url (it may carry a customer's token,
 * S-099). The job reads a whole month inside one repeatable-read transaction, so the pages are one snapshot.
 */
create or replace function messaging.archive_rows(p_month date, p_after_at timestamptz, p_after_id bigint, p_limit int)
returns table (id bigint, accepted_at timestamptz, status text, line jsonb)
language sql stable set search_path = pg_catalog, pg_temp as $$
  select m.id, m.accepted_at, m.status,
         (to_jsonb(m) - 'report_url') || jsonb_build_object('route', (select to_jsonb(r) - 'message_id' from messaging.message_routes r where r.message_id = m.id),
           -- The first partner of a re-sent message, with what it cost us (S-112).
           'resend', (select to_jsonb(s) - 'message_id' from messaging.message_resends s where s.message_id = m.id),
           -- The retry draft a failed message went into, if any (step 10b), so the record says it was sent again.
           'retried', (select to_jsonb(x) - 'message_id' - 'tenant_id' from messaging.message_retries x where x.message_id = m.id))
    from messaging.messages m
   where m.accepted_at >= p_month and m.accepted_at < (p_month + interval '1 month')
     and (m.accepted_at, m.id) > (p_after_at, p_after_id)
     and m.status in ('delivered','failed','expired','rejected','unknown','cancelled')
   order by m.accepted_at, m.id limit least(greatest(p_limit, 1), 10000)
$$;

-- Starts an export (in the job's snapshot transaction). Refused while another waits: finish or abandon it first.
create or replace function messaging.archive_begin(p_month date, p_key_version int) returns bigint
language plpgsql volatile set search_path = pg_catalog, pg_temp as $$
declare v bigint;
begin
  if exists (select 1 from messaging.archive_exports where state = 'exported') then raise exception 'archive: an export is waiting'; end if;
  -- The key is set when the export is recorded (archive_exported); a placeholder keeps the row valid meanwhile.
  insert into messaging.archive_exports(month, state, rows, sha256, r2_key, key_version)
  values (p_month, 'exported', 0, repeat('0', 64), 'sms-archive/' || to_char(p_month, 'YYYY-MM') || '-0-' || substr(md5(random()::text), 1, 12) || '.ndjson.gz.gpg', p_key_version)
  returning id into v;
  return v;
end $$;

-- Records which messages a page holds (ids and their status now), during the export.
create or replace function messaging.archive_hold(p_export bigint, p_ids bigint[], p_statuses text[]) returns void
language sql volatile set search_path = pg_catalog, pg_temp as $$
  insert into messaging.archive_export_ids(export_id, message_id, status)
  select p_export, x.id, x.st from unnest(p_ids, p_statuses) as x(id, st)
$$;

-- Finishes recording an export: its row count and checksum, and its R2 name (month, export id, start of checksum).
-- The export id is in the name so that a month exported again after an abandoned try never reuses a name: an object
-- that half-landed under the old name can't be mistaken for the new one.
create or replace function messaging.archive_exported(p_export bigint, p_rows bigint, p_sha text) returns text
language plpgsql volatile set search_path = pg_catalog, pg_temp as $$
declare v_key text;
begin
  if p_rows <> (select count(*) from messaging.archive_export_ids where export_id = p_export) then raise exception 'archive: row count does not match'; end if;
  update messaging.archive_exports set rows = p_rows, sha256 = p_sha,
         r2_key = 'sms-archive/' || to_char(month, 'YYYY-MM') || '-' || id || '-' || substr(p_sha, 1, 12) || '.ndjson.gz.gpg'
   where id = p_export and state = 'exported' returning r2_key into v_key;
  if v_key is null then raise exception 'archive: no such export'; end if;
  return v_key;
end $$;

-- The export waiting to be checked and removed, if any (the job resumes it rather than starting another, S-096).
create or replace function messaging.archive_waiting()
returns table (id bigint, month date, rows bigint, sha256 text, r2_key text, removed bigint)
language sql stable set search_path = pg_catalog, pg_temp as $$
  select e.id, e.month, e.rows, e.sha256, e.r2_key, e.removed from messaging.archive_exports e where e.state = 'exported'
$$;

-- Gives up a waiting export whose upload never landed. Only before anything was removed: after that, the uploaded
-- copy is the only one of the removed rows, so the export must be finished, not started again.
create or replace function messaging.archive_abandon(p_export bigint) returns void
language plpgsql volatile set search_path = pg_catalog, pg_temp as $$
begin
  update messaging.archive_exports set state = 'abandoned', finished_at = now() where id = p_export and state = 'exported' and removed = 0;
  if not found then raise exception 'archive: only a waiting export with nothing removed can be abandoned'; end if;
  delete from messaging.archive_export_ids where export_id = p_export;
end $$;

/*
 * Removes up to p_limit of an export's messages, once the uploaded copy was checked (p_rows and p_sha must match the
 * export). Only the exported ids whose status is still the archived one; a message that changed since stays and goes
 * in a later export. Each batch adds what it removes to archived_totals in the same transaction. Returns how many
 * were removed; 0 ends the export.
 */
create or replace function messaging.archive_remove(p_export bigint, p_rows bigint, p_sha text, p_limit int) returns int
language plpgsql volatile set search_path = pg_catalog, pg_temp as $$
declare e messaging.archive_exports%rowtype; n int; v_ids bigint[];
begin
  select * into e from messaging.archive_exports where id = p_export for update;
  if not found or e.state <> 'exported' or e.rows <> p_rows or e.sha256 <> p_sha then
    raise exception 'archive: export % does not match', p_export;
  end if;
  with batch as (
    select x.message_id from messaging.archive_export_ids x where x.export_id = p_export order by x.message_id limit least(greatest(p_limit, 1), 10000)
  ), gone as (
    delete from messaging.archive_export_ids x using batch b where x.export_id = p_export and x.message_id = b.message_id
    returning x.message_id, x.status
  )
  select array_agg(m.id) into v_ids from gone g join messaging.messages m on m.id = g.message_id and m.status = g.status;
  if not exists (select 1 from messaging.archive_export_ids where export_id = p_export) and v_ids is null then
    update messaging.archive_exports set state = 'removed', finished_at = now() where id = p_export;
    return 0;
  end if;
  if v_ids is null then return -1; end if;  -- a batch of only changed rows: nothing removed, carry on
  insert into messaging.archived_totals as t (tenant_id, month, messages, priced_ucr)
  select m.tenant_id, e.month, count(*), sum(m.price_ucr) from messaging.messages m where m.id = any(v_ids) group by m.tenant_id
  on conflict (tenant_id, month) do update set messages = t.messages + excluded.messages, priced_ucr = t.priced_ucr + excluded.priced_ucr;
  delete from messaging.webhook_deliveries d where d.message_id = any(v_ids);
  delete from messaging.messages m where m.id = any(v_ids);
  get diagnostics n = row_count;
  update messaging.archive_exports set removed = removed + n where id = p_export;
  return n;
end $$;
revoke all on function messaging.archive_due(), messaging.archive_rows(date, timestamptz, bigint, int), messaging.archive_begin(date, int),
  messaging.archive_hold(bigint, bigint[], text[]), messaging.archive_exported(bigint, bigint, text), messaging.archive_waiting(),
  messaging.archive_abandon(bigint), messaging.archive_remove(bigint, bigint, text, int) from public;

-- ---------- HTTP API (step 6, sms/design/http-api.md) ----------

-- Answers to requests sent with an Idempotency-Key, so a retried request returns the first answer and sends nothing
-- again. Platform-only like message_routes: only the gateway reaches it, through the functions below. The request's
-- hash is kept so the same key with a different body is refused rather than answered with someone else's result.
create table messaging.http_idempotency (
  api_key_id uuid not null references messaging.api_keys(id),
  idem_key text not null check (char_length(idem_key) between 1 and 100),
  request_hash text not null check (request_hash ~ '^[0-9a-f]{64}$'),
  status_code int check (status_code between 200 and 599),
  response text check (octet_length(response) <= 1048576),
  created_at timestamptz not null default now(),
  primary key (api_key_id, idem_key)
);
create index on messaging.http_idempotency(created_at);
alter table messaging.http_idempotency enable row level security;
alter table messaging.http_idempotency force row level security;
create policy platform_only on messaging.http_idempotency using ((select app.is_platform())) with check ((select app.is_platform()));
-- Read-only for the app, and only in the platform context (the super admin, when investigating a customer's report).
grant select on messaging.http_idempotency to proveandlaunch_app;

/*
 * Starts a request with an Idempotency-Key. Answers 'new' (go ahead; the key is now taken), 'done' with the first
 * answer, 'clash' (same key, different request) or 'pending' (the first is still running or stopped part way).
 * A pending key is never handed out again (finding S-053): the first run may have accepted some numbers, so running
 * it again could send and charge twice. The client checks GET /v1/messages for its reference, or uses a new key; a
 * pending row expires with the rest after 24 hours.
 */
create or replace function messaging.gw_idem_begin(p_key uuid, p_idem text, p_hash text)
returns table (state text, status_code int, response text)
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare r record;
begin
  delete from messaging.http_idempotency h where h.api_key_id = p_key and h.idem_key = p_idem and h.created_at < now() - interval '24 hours';
  insert into messaging.http_idempotency(api_key_id, idem_key, request_hash) values (p_key, p_idem, p_hash) on conflict do nothing;
  if found then return query select 'new'::text, null::int, null::text; return; end if;
  select * into r from messaging.http_idempotency h where h.api_key_id = p_key and h.idem_key = p_idem for update;
  if r.request_hash <> p_hash then return query select 'clash'::text, null::int, null::text; return; end if;
  if r.response is not null then return query select 'done'::text, r.status_code, r.response; return; end if;
  return query select 'pending'::text, null::int, null::text;
end $$;

-- Saves the answer for an Idempotency-Key the request started with gw_idem_begin. A null status lets the key go
-- (the request failed on our side before anything was accepted), so the client's retry runs again.
create or replace function messaging.gw_idem_finish(p_key uuid, p_idem text, p_status int, p_response text) returns void
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
begin
  if p_status is null then
    delete from messaging.http_idempotency where api_key_id = p_key and idem_key = p_idem and response is null;
  else
    update messaging.http_idempotency set status_code = p_status, response = p_response
     where api_key_id = p_key and idem_key = p_idem and response is null;
  end if;
end $$;

-- The business behind an active LIVE key, or null. Every message read below is limited to that business's own
-- messages. A test key reads none (finding S-055): it is for trying the API, and its holder may not be trusted with
-- real numbers, sender names and references.
create or replace function messaging.key_tenant(p_key uuid) returns uuid
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select k.tenant_id from messaging.api_keys k where k.id = p_key and k.status = 'active' and k.mode = 'live'
$$;
revoke all on function messaging.key_tenant(uuid) from public;

/*
 * What an error code means, in plain words for the business (lesson from today's platform: raw codes helped nobody).
 * Never names a partner. Codes come in three kinds, as the gateway records them:
 *   - words and 0x4xx numbers of our own (held_refused, text_unreadable, restart, 1025-1027, 1040-1042);
 *   - SMPP command_status numbers (decimal) from a partner refusing the submit;
 *   - 'dlr:<n>' from a partner's delivery report. These vary by partner and network, so only the common GSM network
 *     codes are named ("usually"); any other gets the general meaning with its number, so support can look it up.
 * Immutable and table-free, so the API, webhooks and the app can all call it cheaply.
 */
create or replace function messaging.gw_error_meaning(p_code text, p_status text) returns text
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case
    when p_code is null then case p_status
      when 'expired' then 'It wasn''t sent before its validity ran out.'
      when 'unknown' then 'The network never confirmed whether it arrived.'
      when 'failed' then 'The network couldn''t deliver it.'
      when 'rejected' then 'It was refused before sending.'
      else null end
    when p_code = 'held_refused' then 'Our team reviewed this held message and didn''t send it.'
    when p_code = 'text_unreadable' then 'It couldn''t be sent because its stored text couldn''t be read. Contact support.'
    when p_code = 'restart' then 'Our service restarted while handing it over, so we can''t tell whether it left. It won''t be sent again.'
    when p_code = '1025' then 'The number is on the Do-Not-Disturb list, which blocks promotional texts.'
    when p_code = '1026' then 'The text or sender name matched a blocked word.'
    when p_code = '1027' then 'There weren''t enough credits to send it.'
    when p_code = '1040' then 'There is no route to this number''s country or network yet. Contact support.'
    when p_code = '1041' then 'Every route to this network was busy. Try again in a few minutes.'
    when p_code = '1042' then 'Only part of this long message went out.'
    when p_code in ('8', '69') then 'The network had a problem taking it. Try again later.'
    when p_code = '10' then 'The sender name was refused by the network. Check that it is registered.'
    when p_code in ('11', '73') then 'The number isn''t valid.'
    when p_code = '72' then 'The sender name isn''t in a form the network accepts.'
    when p_code in ('20', '88') then 'The network was too busy to take it. Try again in a few minutes.'
    when p_code = '98' then 'Its validity period was refused by the network.'
    when p_code = '1' then 'The message was too long for the network.'
    when p_code = 'dlr:1' then 'The number isn''t in use (usually).'
    when p_code in ('dlr:9', 'dlr:13') then 'The number is barred from receiving texts (usually).'
    when p_code = 'dlr:11' then 'This number can''t receive texts (usually).'
    when p_code = 'dlr:27' then 'The phone was off or out of coverage until the message expired (usually).'
    when p_code = 'dlr:31' then 'The phone was busy and couldn''t take it (usually).'
    when p_code = 'dlr:32' then 'The phone couldn''t take it, often because its inbox was full (usually).'
    when p_code in ('dlr:34', 'dlr:36') then 'The mobile network had a fault (usually). Try again later.'
    when p_code like 'dlr:%' then 'The network couldn''t deliver it (network code ' || substr(p_code, 5, 10) || ').'
    else 'It couldn''t be sent (code ' || left(p_code, 20) || '). Contact support if this keeps happening.'
  end
$$;

-- ---------- Failure bursts and the daily failure summary (step 10c, sms/design/lessons-from-current-platform.md) ----------

-- When a route's failures count as a burst, set by the super admin (one row). A route here is a country, network,
-- class and partner. Small numbers are ignored so a handful of bad numbers can't raise an alert. summary_day is the
-- last UTC day the daily summary covered, so it runs once a day however often the scheduled check ticks.
create table messaging.failure_alert_settings (
  id boolean primary key default true check (id),
  enabled boolean not null default true,
  window_minutes int not null default 30 check (window_minutes between 5 and 240),
  min_answered int not null default 50 check (min_answered between 10 and 1000000),
  failed_pct int not null default 30 check (failed_pct between 1 and 100),
  summary_day date,
  updated_by uuid,
  updated_at timestamptz not null default now()
);
insert into messaging.failure_alert_settings default values;
alter table messaging.failure_alert_settings enable row level security;
alter table messaging.failure_alert_settings force row level security;
create policy platform_only on messaging.failure_alert_settings using ((select app.is_platform())) with check ((select app.is_platform()));
grant select, update (enabled, window_minutes, min_answered, failed_pct, summary_day, updated_by, updated_at)
  on messaging.failure_alert_settings to proveandlaunch_app;

/*
 * Answered and failed messages per route (country, network, class, partner) for messages sent in [p_from, p_to), with
 * the most common failure code and its plain meaning (plus messages no partner took, with partner_id null). Platform only: it names partners. Answered means delivered, failed, expired or
 * unknown; a message still waiting for its report isn't counted yet. As in roll_partner_health, only messages a
 * partner took (partner_ref set) count, and re-sent messages are left out (their first partner's silence is already
 * in partner health). At most 31 days, read through the submitted_at index.
 */
create or replace function messaging.route_failures(p_from timestamptz, p_to timestamptz)
returns table (country text, network text, class text, partner_id uuid, partner_name text, answered bigint, failed bigint,
               failed_pct numeric, top_code text, top_code_count bigint, top_meaning text)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
#variable_conflict use_column
begin
  if not (select app.is_platform()) then
    raise exception 'route_failures is for the platform' using errcode = 'insufficient_privilege';
  end if;
  if p_from is null or p_to is null or p_to <= p_from or p_to - p_from > interval '31 days' then
    raise exception 'route_failures covers 1 second to 31 days' using errcode = '22023';
  end if;
  return query
  with x as (
    select m.country, m.network, m.class, r.partner_id, m.status, coalesce(m.error_code, m.status) as code
      from messaging.messages m join messaging.message_routes r on r.message_id = m.id and r.partner_ref is not null
     where m.submitted_at >= p_from and m.submitted_at < p_to
       and m.status in ('delivered','failed','expired','unknown')
       and not exists (select 1 from messaging.message_resends s where s.message_id = m.id)
    union all
    -- Messages no partner took: every partner refused the submit, or there was no route or capacity. They show as a
    -- route with no partner, by when they were accepted (they were never submitted), so a network nobody can reach
    -- still raises an alert (finding S-117). Codes the business caused (Do-Not-Disturb, blocked words, credit) are not
    -- route failures and are left out.
    select m.country, m.network, m.class, null::uuid, m.status, coalesce(m.error_code, m.status)
      from messaging.messages m
     where m.accepted_at >= p_from and m.accepted_at < p_to
       and m.status in ('failed','rejected') and m.error_code in ('8','10','20','69','72','88','1040','1041')
       and not exists (select 1 from messaging.message_routes r where r.message_id = m.id and r.partner_ref is not null)
  ), g as (
    select x.country, x.network, x.class, x.partner_id, count(*) as answered,
           count(*) filter (where x.status <> 'delivered') as failed
      from x group by 1, 2, 3, 4
  ), c as (
    select distinct on (x.country, x.network, x.class, x.partner_id) x.country, x.network, x.class, x.partner_id, x.code, count(*) as n
      from x where x.status <> 'delivered'
     group by 1, 2, 3, 4, 5
     order by x.country, x.network, x.class, x.partner_id, count(*) desc, x.code
  )
  select g.country, g.network, g.class, g.partner_id, coalesce(p.name, 'no partner'), g.answered, g.failed,
         round(100.0 * g.failed / g.answered, 1), c.code, c.n,
         -- A status stands in for a missing code (coalesce above); the meaning reads it as a status then.
         messaging.gw_error_meaning(case when c.code in ('failed','expired','unknown') then null else c.code end, c.code)
    from g left join messaging.partners p on p.id = g.partner_id
    left join c on c.country = g.country and c.network = g.network and c.class = g.class and c.partner_id is not distinct from g.partner_id
   order by g.failed desc, g.country, g.network, g.class, p.name;
end $$;

/*
 * Routes failing now: over the settings' window, at least min_answered answered and failed_pct failed. For the
 * scheduled check only (system context), which raises one alert per route an hour. Nothing when switched off.
 */
create or replace function messaging.failure_bursts()
returns table (country text, network text, class text, partner_id uuid, partner_name text, answered bigint, failed bigint,
               failed_pct numeric, top_code text, top_code_count bigint, top_meaning text, window_minutes int)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
#variable_conflict use_column
declare s messaging.failure_alert_settings;
begin
  if not (select app.is_platform()) or (select app.is_staff()) then
    raise exception 'failure_bursts is for the scheduled check' using errcode = 'insufficient_privilege';
  end if;
  select * into s from messaging.failure_alert_settings;
  if s is null or not s.enabled then return; end if;
  return query
  select f.country, f.network, f.class, f.partner_id, f.partner_name, f.answered, f.failed, f.failed_pct, f.top_code, f.top_code_count, f.top_meaning, s.window_minutes
    from messaging.route_failures(now() - make_interval(mins => s.window_minutes), now()) f
   where f.answered >= s.min_answered and f.failed_pct >= s.failed_pct;
end $$;
revoke all on function messaging.route_failures(timestamptz, timestamptz), messaging.failure_bursts() from public;
grant execute on function messaging.route_failures(timestamptz, timestamptz), messaging.failure_bursts() to proveandlaunch_app;

/*
 * One message's status for GET /v1/messages/{id}, or nothing when the id isn't this business's. Never the text, the
 * partner or our cost. The id is the random ref, so ids can't be counted.
 */
create or replace function messaging.gw_message(p_key uuid, p_ref text)
returns table (ref text, status text, class text, sender text, msisdn bigint, parts smallint, price_ucr bigint, error_code text,
               customer_ref text, accepted_at timestamptz, release_at timestamptz, submitted_at timestamptz, done_at timestamptz)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select m.ref, m.status, m.class, m.sender, m.msisdn, m.parts, m.price_ucr, m.error_code, m.customer_ref, m.accepted_at,
         m.release_at, m.submitted_at, m.done_at
  from messaging.messages m where m.ref = p_ref and m.tenant_id = messaging.key_tenant(p_key)
$$;

/*
 * Recent messages for GET /v1/messages, newest first, at most 100 a page and 90 days back. The page after one ends
 * with the ref of its last row (keyset paging on accepted_at, id), so no internal id or count is ever shown.
 */
create or replace function messaging.gw_messages(p_key uuid, p_since timestamptz, p_status text, p_after text, p_limit int)
returns table (ref text, status text, class text, sender text, msisdn bigint, parts smallint, price_ucr bigint, error_code text,
               customer_ref text, accepted_at timestamptz, release_at timestamptz, submitted_at timestamptz, done_at timestamptz)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  with t as (select messaging.key_tenant(p_key) tenant),
  cur as (select m.accepted_at, m.id from messaging.messages m, t where m.ref = p_after and m.tenant_id = t.tenant)
  select m.ref, m.status, m.class, m.sender, m.msisdn, m.parts, m.price_ucr, m.error_code, m.customer_ref, m.accepted_at,
         m.release_at, m.submitted_at, m.done_at
  from messaging.messages m, t
  where m.tenant_id = t.tenant
    and m.accepted_at >= greatest(coalesce(p_since, now() - interval '90 days'), now() - interval '90 days')
    and (p_status is null or m.status = p_status)
    and (p_after is null or (m.accepted_at, m.id) < (select cur.accepted_at, cur.id from cur))
  order by m.accepted_at desc, m.id desc
  limit least(greatest(coalesce(p_limit, 50), 1), 100)
$$;

-- Credits a business can spend on SMS now, in micro-credits (the ledger balance less the carried fraction).
create or replace function messaging.gw_balance(p_key uuid) returns bigint
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  -- Any active key, test included: the balance is what a test send would be checked against.
  select billing.sms_balance_ucr(k.tenant_id) - coalesce((select c.ucr from messaging.charge_carry c where c.tenant_id = k.tenant_id), 0)
  from messaging.api_keys k where k.id = p_key and k.status = 'active'
$$;

-- Marks a key used (for the business's key list), at most once a minute per key so busy keys don't write per request.
create or replace function messaging.gw_key_used(p_key uuid) returns void
language sql volatile security definer set search_path = pg_catalog, pg_temp as $$
  update messaging.api_keys set last_used_at = now()
   where id = p_key and (last_used_at is null or last_used_at < now() - interval '1 minute')
$$;

-- ---------- Campaign feeder (step 7, sms/design/queuing.md) ----------

-- Running campaigns whose start has come, with what the feeder needs: sender names the business may use, its speed
-- (the lower of the business's and the platform's), and whether it may text at all.
create or replace function messaging.gw_campaigns_due()
returns table (id uuid, tenant_id uuid, sender text, class text, text_enc text, per_minute int, can_text boolean, senders text[], reviewed boolean)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  -- Fair across businesses (finding S-070): each business's oldest campaigns first, interleaved, so one business's
  -- many campaigns never push another's out. The speed is the lowest of the business's choice, the campaign's own
  -- ceiling and the business's platform ceiling (6,000 a minute unless the super admin sets another).
  select d.id, d.tenant_id, d.sender, d.class, d.text_enc, d.per_minute, d.can_text, d.senders, d.reviewed from (
    select c.id, c.tenant_id, c.sender, c.class, c.text_enc, c.start_at, c.reviewed,
           least(c.per_minute, coalesce(c.platform_cap_per_minute, c.per_minute), messaging.campaign_limit(c.tenant_id, 'per_minute')) per_minute,
           identity.can_text(c.tenant_id) can_text,
           coalesce((select array_agg(distinct s.sender) from messaging.sender_ids s where s.tenant_id = c.tenant_id and s.status = 'approved'), '{}') senders,
           row_number() over (partition by c.tenant_id order by c.start_at, c.id) rn
    from messaging.campaigns c where c.status = 'running' and c.start_at <= now()) d
  where d.rn <= 10
  order by d.rn, d.start_at limit 2000
$$;

-- The next p_limit waiting numbers of a running campaign, in upload order. Nothing changes until gw_campaign_mark,
-- so a gateway that stops mid-batch simply takes the same numbers again: each keeps its ref (ref_id), so the ones already
-- accepted come back marked accepted and are never charged or sent twice.
create or replace function messaging.gw_campaign_take(p_campaign uuid, p_limit int)
returns table (seq int, msisdn bigint, ref text, accepted boolean)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  -- accepted: this number already became a message before a restart (finding S-068). The feeder marks it done
  -- without running it through the checks again, which a newly added DND entry or rule could fail.
  select r.seq, r.msisdn, lpad(to_hex(r.ref_id), 16, '0'),
         exists (select 1 from messaging.messages m where m.ref = lpad(to_hex(r.ref_id), 16, '0') and m.campaign_id = p_campaign)
    from messaging.campaign_recipients r join messaging.campaigns c on c.id = r.campaign_id
   where r.campaign_id = p_campaign and r.state = 0 and c.status = 'running'
     -- Only numbers checked against the opt-out list in the last 15 minutes (S-180, S-190).
     and r.seq <= c.screened_seq and c.screened_at > now() - interval '15 minutes'
   order by r.seq limit least(greatest(p_limit, 0), 1000)
$$;

-- ---------- Opt-out check at send time (finding S-180, owner's decision 14 Dec 2026) ----------

-- Running campaigns starting within 10 minutes or already sending, with numbers waiting, for the scheduled job: the
-- longest-unchecked first, at most 3 per business per tick so one business's many campaigns can't hold back another's
-- (S-193). speed is the real one the gateway sends at (the lowest of the business's choice, the campaign's ceiling and
-- the business's limit), so the window checked is about ten minutes of real sending (S-190). System context only.
create or replace function messaging.campaigns_to_screen()
returns table (id uuid, tenant_id uuid, speed int)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not (select app.is_platform()) or (select app.is_staff()) then
    raise exception 'campaigns_to_screen is for the scheduled job' using errcode = 'insufficient_privilege';
  end if;
  return query select d.id, d.tenant_id, d.speed from (
    select c.id, c.tenant_id, c.screened_at,
           least(c.per_minute, coalesce(c.platform_cap_per_minute, c.per_minute), messaging.campaign_limit(c.tenant_id, 'per_minute')) speed,
           row_number() over (partition by c.tenant_id order by c.screened_at nulls first, c.start_at) rn
      from messaging.campaigns c
     where c.status = 'running' and c.start_at <= now() + interval '10 minutes'
       and exists (select 1 from messaging.campaign_recipients r where r.campaign_id = c.id and r.state = 0)) d
   where d.rn <= 3
   order by d.screened_at nulls first limit 50;
end $$;

-- Records one check. The caller read the waiting numbers after p_from, up to p_upto, and found p_out (seqs) on the
-- opt-out list. Under the campaign's lock it is refused unless no number at or before p_from is still waiting, so a
-- check that started from an old point can't release numbers it never read (S-191). Opted-out numbers are refused,
-- never charged, unless one already became a message before a gateway restart: that one was sent and charged (S-192).
-- Only the scheduled job's system context for the campaign's own business may call it, so no business can mark its
-- numbers checked without the check. A campaign with nothing left waiting is done.
create or replace function messaging.screen_campaign(p_campaign uuid, p_from int, p_upto int, p_out int[]) returns int
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare n int; v_tenant uuid;
begin
  select c.tenant_id into v_tenant from messaging.campaigns c where c.id = p_campaign for update;
  if v_tenant is null or (select app.current_tenant()) is distinct from v_tenant
     or (select app.current_user_id()) is distinct from '00000000-0000-0000-0000-000000000000'::uuid then
    raise exception 'screen_campaign is for the scheduled job' using errcode = 'insufficient_privilege';
  end if;
  if coalesce(array_length(p_out, 1), 0) > 50000 or p_upto < p_from then raise exception 'screen_campaign: bad batch'; end if;
  if exists (select 1 from messaging.campaign_recipients r where r.campaign_id = p_campaign and r.state = 0 and r.seq <= p_from) then
    return 0; -- the job checks again from the first waiting number next tick
  end if;
  update messaging.campaign_recipients r set state = 2
   where r.campaign_id = p_campaign and r.state = 0 and r.seq = any(coalesce(p_out, '{}')) and r.seq > p_from and r.seq <= p_upto
     and not exists (select 1 from messaging.messages m where m.ref = lpad(to_hex(r.ref_id), 16, '0') and m.campaign_id = p_campaign);
  get diagnostics n = row_count;
  update messaging.campaigns c set screened_seq = p_upto, screened_at = now(), refused = c.refused + n, opted_out = c.opted_out + n
   where c.id = p_campaign;
  if n > 0 and not exists (select 1 from messaging.campaign_recipients r where r.campaign_id = p_campaign and r.state = 0) then
    update messaging.campaigns c set status = 'done', finished_at = now() where c.id = p_campaign and c.status = 'running';
  end if;
  return n;
end $$;
revoke all on function messaging.campaigns_to_screen(), messaging.screen_campaign(uuid, int, int, int[]) from public;
grant execute on function messaging.campaigns_to_screen(), messaging.screen_campaign(uuid, int, int, int[]) to proveandlaunch_app;

/*
 * Records what happened to a batch of numbers ([{seq, ok}]) and updates the counts; a campaign with no number left
 * waiting is done. p_pause (no_credit, not_allowed) pauses it with that reason, leaving the rest waiting, so the
 * business can top up and resume.
 */
create or replace function messaging.gw_campaign_mark(p_campaign uuid, p_results jsonb, p_pause text) returns text
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare v_ok int; v_no int; v_status text;
begin
  if jsonb_typeof(p_results) <> 'array' or jsonb_array_length(p_results) > 1000 then raise exception 'gw_campaign_mark: bad batch'; end if;
  -- The campaign row first, the same order as screen_campaign, so the two never deadlock (S-191).
  perform 1 from messaging.campaigns c where c.id = p_campaign for update;
  with r as (select (e->>'seq')::int seq, (e->>'ok')::boolean ok from jsonb_array_elements(p_results) e),
  u as (update messaging.campaign_recipients cr set state = case when r.ok then 1 else 2 end
          from r where cr.campaign_id = p_campaign and cr.seq = r.seq and cr.state = 0 returning r.ok)
  select count(*) filter (where ok), count(*) filter (where not ok) into v_ok, v_no from u;
  update messaging.campaigns c set accepted = c.accepted + v_ok, refused = c.refused + v_no where c.id = p_campaign;
  if p_pause is not null then
    update messaging.campaigns c set status = 'paused', status_reason = left(p_pause, 40) where c.id = p_campaign and c.status = 'running';
  elsif not exists (select 1 from messaging.campaign_recipients cr where cr.campaign_id = p_campaign and cr.state = 0) then
    update messaging.campaigns c set status = 'done', finished_at = now() where c.id = p_campaign and c.status = 'running';
  end if;
  select c.status into v_status from messaging.campaigns c where c.id = p_campaign;
  return v_status;
end $$;

-- ---------- Delivery reports to the business's webhooks (step 6b, sms/design/http-api.md) ----------

-- The business's default webhook for HTTP API messages. The signing secret is never stored: it is derived from
-- SMS_WEBHOOK_KEY, the business and secret_version (HMAC-SHA256), so the app can show it once and the gateway can sign
-- with it, and a database leak gives neither. Rotating bumps the version.
create table messaging.webhook_settings (
  tenant_id uuid primary key references identity.tenants(id),
  url text check (url ~ '^https://' and char_length(url) <= 500),
  secret_version int not null default 1 check (secret_version between 1 and 1000000),
  updated_by uuid,
  updated_at timestamptz not null default now()
);
alter table messaging.webhook_settings enable row level security;
alter table messaging.webhook_settings force row level security;
create policy tenant_isolation on messaging.webhook_settings
  using ((select app.is_platform()) or tenant_id = (select app.current_tenant()))
  with check ((select app.is_platform()) or tenant_id = (select app.current_tenant()));
grant select, insert, update (url, secret_version, updated_by, updated_at) on messaging.webhook_settings to proveandlaunch_app;

/*
 * Keeps the secret version honest and moves queued reports with the address (findings S-060, S-061). A business
 * starts at version 1 and may only go up one at a time, so it can never return to a secret that leaked. When the
 * address changes, reports still waiting for the old one follow the new one (or are given up if it was removed), so
 * phone numbers don't keep going to an address the business stopped using.
 */
create or replace function messaging.guard_webhook_settings() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'INSERT' then
    if new.secret_version <> 1 then raise exception 'a webhook secret starts at version 1' using errcode = 'check_violation'; end if;
    return new;
  end if;
  if new.secret_version not in (old.secret_version, old.secret_version + 1) then
    raise exception 'a webhook secret only moves to the next version' using errcode = 'check_violation';
  end if;
  if new.url is distinct from old.url then
    if new.url is null then
      update messaging.webhook_deliveries d set status = 'dead', last_error = 'address removed', lease_until = null
       where d.tenant_id = new.tenant_id and d.url = old.url and d.status in ('pending','sending');
    else
      update messaging.webhook_deliveries d set url = new.url
       where d.tenant_id = new.tenant_id and d.url = old.url and d.status in ('pending','sending');
    end if;
  end if;
  return new;
end $$;
revoke all on function messaging.guard_webhook_settings() from public;
create trigger guard_webhook_settings before insert or update on messaging.webhook_settings
  for each row execute function messaging.guard_webhook_settings();

-- One delivery report waiting to be posted, or posted. Made by a trigger when an HTTP API message reaches a final
-- status, in the same transaction, so a report is never lost between the status change and the queue. The business
-- reads its own (for a Developers tab later); only the gateway writes, through the functions below.
create table messaging.webhook_deliveries (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references identity.tenants(id),
  message_id bigint not null references messaging.messages(id),
  url text not null check (char_length(url) <= 500),
  body text not null check (octet_length(body) <= 4096),
  status text not null default 'pending' check (status in ('pending','sending','done','dead')),
  attempts int not null default 0 check (attempts between 0 and 100),
  next_at timestamptz not null default now(),
  lease_until timestamptz,
  last_error text check (char_length(last_error) <= 200),
  created_at timestamptz not null default now(),
  done_at timestamptz,
  unique (message_id, body)
);
create index webhook_deliveries_due on messaging.webhook_deliveries(next_at) where status in ('pending','sending');
create index on messaging.webhook_deliveries(tenant_id, created_at desc);
create index webhook_deliveries_waiting on messaging.webhook_deliveries(tenant_id) where status in ('pending','sending');
alter table messaging.webhook_deliveries enable row level security;
alter table messaging.webhook_deliveries force row level security;
create policy tenant_read on messaging.webhook_deliveries for select
  using ((select app.is_platform()) or tenant_id = (select app.current_tenant()));
-- The body holds the customer's numbers and references, so staff read it only in a support session, as messages.
create policy support_gate on messaging.webhook_deliveries as restrictive for all to public
  using (not (select app.is_staff()) or app.support_open(tenant_id)) with check (not (select app.is_staff()));
grant select on messaging.webhook_deliveries to proveandlaunch_app;

-- Queues a report when an HTTP API message reaches a final status and the business has somewhere to send it. The
-- body is fixed here (our id, status, error code, the customer's reference, number, parts, time), never the text.
create or replace function messaging.queue_webhook() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_url text;
begin
  if new.door <> 'http' or new.status not in ('delivered','failed','expired','rejected','unknown','cancelled')
     or new.status is not distinct from old.status then return new; end if;
  v_url := coalesce(new.report_url, (select w.url from messaging.webhook_settings w where w.tenant_id = new.tenant_id));
  if v_url is null then return new; end if;
  -- At most 10,000 reports waiting per business (finding S-064): beyond that the receiver is down or switched off,
  -- and the business still has GET /v1/messages.
  if (select count(*) from (select 1 from messaging.webhook_deliveries d where d.tenant_id = new.tenant_id
        and d.status in ('pending','sending') limit 10000) x) >= 10000 then return new; end if;
  insert into messaging.webhook_deliveries(tenant_id, message_id, url, body)
  -- event_id is inside the signed body (finding S-062): the same on every retry, so a receiver de-duplicates on it.
  values (new.tenant_id, new.id, v_url, jsonb_build_object('event', 'message.status', 'event_id', new.ref || '.' || new.status,
    'id', new.ref, 'status', new.status,
    'error_code', new.error_code, 'error_meaning', messaging.gw_error_meaning(new.error_code, new.status), 'reference', new.customer_ref, 'to', new.msisdn::text, 'parts', new.parts,
    'done_at', to_char(coalesce(new.done_at, now()) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))::text)
  on conflict (message_id, body) do nothing;
  return new;
end $$;
revoke all on function messaging.queue_webhook() from public;
create trigger queue_webhook after update of status on messaging.messages for each row execute function messaging.queue_webhook();

/*
 * Hands the gateway up to p_limit reports that are due, leased for 2 minutes so two gateways (or a restart) never
 * post the same one at once. A lease that ran out (the gateway stopped mid-post) is handed out again; the receiver
 * may see a report twice and is told to de-duplicate on PL-Event-Id.
 */
create or replace function messaging.gw_webhooks_due(p_limit int, p_skip uuid[])
returns table (id bigint, tenant_id uuid, url text, body text, attempts int, secret_version int)
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
begin
  -- Fair shares (finding S-059): at most 2 reports per business per call, none for businesses the gateway says
  -- already have reports in flight (p_skip), oldest first across businesses.
  return query
  with ready as (
    select d.id, d.tenant_id, d.next_at, row_number() over (partition by d.tenant_id order by d.next_at) n
      from messaging.webhook_deliveries d
     where d.next_at <= now() and (d.status = 'pending' or (d.status = 'sending' and d.lease_until < now()))
       and not (d.tenant_id = any(coalesce(p_skip, '{}')))
  ), due as (
    select d.id from messaging.webhook_deliveries d join ready r on r.id = d.id
     where r.n <= 2 order by r.next_at limit least(greatest(p_limit, 0), 500) for update of d skip locked
  )
  update messaging.webhook_deliveries d set status = 'sending', lease_until = now() + interval '2 minutes'
    from due where d.id = due.id
  returning d.id, d.tenant_id, d.url, d.body, d.attempts,
    coalesce((select w.secret_version from messaging.webhook_settings w where w.tenant_id = d.tenant_id), 1);
end $$;

/*
 * Records one post: done on a 2xx, otherwise tried again after 30 s, doubling to at most an hour, and given up
 * ('dead') 24 hours after the report was made. Only a delivery the gateway holds the lease for is changed.
 */
create or replace function messaging.gw_webhook_done(p_id bigint, p_ok boolean, p_error text) returns void
language sql volatile security definer set search_path = pg_catalog, pg_temp as $$
  update messaging.webhook_deliveries d set
    status = case when p_ok then 'done' when d.created_at < now() - interval '24 hours' then 'dead' else 'pending' end,
    attempts = least(d.attempts + 1, 100),
    next_at = case when p_ok then d.next_at else now() + least(interval '30 seconds' * power(2, least(d.attempts, 10)), interval '1 hour') end,
    last_error = case when p_ok then null else left(p_error, 200) end,
    done_at = case when p_ok then now() else d.done_at end,
    lease_until = null
  where d.id = p_id and d.status = 'sending'
$$;

-- Nobody but the gateway role (and the owner) may run the gw_* functions.
do $$
declare f text;
begin
  foreach f in array array['messaging.gw_login(text)','messaging.gw_prices()','messaging.gw_allowed_ranges()','messaging.gw_api_key(text)',
    'messaging.gw_bound(uuid)','messaging.gw_accept(text, uuid, jsonb)','messaging.gw_accepted(text, uuid, text)','messaging.gw_claim(bigint[])',
    'messaging.gw_lease()','messaging.gw_open(bigint, int, timestamptz)',
    'messaging.gw_mark(jsonb)','messaging.gw_report(uuid, text, text, text)','messaging.gw_config()',
    'messaging.gw_partner_secret(uuid)','messaging.purge_old_texts()','messaging.gw_idem_begin(uuid, text, text)','messaging.gw_idem_finish(uuid, text, int, text)',
    'messaging.gw_message(uuid, text)','messaging.gw_messages(uuid, timestamptz, text, text, int)','messaging.gw_balance(uuid)',
    'messaging.gw_key_used(uuid)','messaging.gw_webhooks_due(int, uuid[])','messaging.gw_webhook_done(bigint, boolean, text)','messaging.guard_api_key()','messaging.guard_webhook_settings()','messaging.gw_campaigns_due()','messaging.gw_campaign_take(uuid, int)',
    'messaging.gw_campaign_mark(uuid, jsonb, text)','messaging.guard_campaign()','messaging.guard_campaign_recipients()',
    'messaging.guard_campaign_recipients_insert()','messaging.gw_partner_status(jsonb)','messaging.gw_inbound(uuid, text, text, text, text)','messaging.gw_inbound_text(bigint, text)','messaging.gw_resend_due(int)','messaging.gw_error_meaning(text, text)','messaging.gw_tenant_plans()','messaging.gw_resend_still_due(bigint)','messaging.gw_markup_prices()'] loop
    execute format('revoke all on function %s from public', f);
  end loop;
end $$;

-- Gives the gateway role its rights: the gw_* functions and nothing else. The role is made by shared/db/bootstrap.ts
-- (local and CI, before migrations) or by scripts/sms-gateway-role.ts on Supabase, which calls this afterwards. Does
-- nothing while the role doesn't exist, so the migration applies either way. Run as the owner; nobody else may call it.
create or replace function messaging.grant_gateway() returns boolean
language plpgsql volatile set search_path = pg_catalog, pg_temp as $$
declare f text;
begin
  if not exists (select 1 from pg_roles where rolname = 'proveandlaunch_smsgw') then return false; end if;
  execute 'grant usage on schema messaging to proveandlaunch_smsgw';
  foreach f in array array['messaging.gw_login(text)','messaging.gw_prices()','messaging.gw_allowed_ranges()','messaging.gw_api_key(text)',
    'messaging.gw_bound(uuid)','messaging.gw_accept(text, uuid, jsonb)','messaging.gw_accepted(text, uuid, text)','messaging.gw_claim(bigint[])',
    'messaging.gw_lease()','messaging.gw_open(bigint, int, timestamptz)',
    'messaging.gw_mark(jsonb)','messaging.gw_report(uuid, text, text, text)','messaging.gw_config()',
    'messaging.gw_partner_secret(uuid)','messaging.purge_old_texts()','messaging.gw_idem_begin(uuid, text, text)','messaging.gw_idem_finish(uuid, text, int, text)',
    'messaging.gw_message(uuid, text)','messaging.gw_messages(uuid, timestamptz, text, text, int)','messaging.gw_balance(uuid)',
    'messaging.gw_key_used(uuid)','messaging.gw_webhooks_due(int, uuid[])','messaging.gw_webhook_done(bigint, boolean, text)',
    'messaging.gw_campaigns_due()','messaging.gw_campaign_take(uuid, int)','messaging.gw_campaign_mark(uuid, jsonb, text)',
    'messaging.gw_partner_status(jsonb)','messaging.gw_inbound(uuid, text, text, text, text)','messaging.gw_inbound_text(bigint, text)','messaging.gw_resend_due(int)','messaging.gw_error_meaning(text, text)','messaging.gw_tenant_plans()','messaging.gw_resend_still_due(bigint)','messaging.gw_markup_prices()'] loop
    execute format('grant execute on function %s to proveandlaunch_smsgw', f);
  end loop;
  return true;
end $$;
revoke all on function messaging.grant_gateway() from public;
select messaging.grant_gateway();
