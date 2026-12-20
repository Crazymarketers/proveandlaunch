-- Our own voice network, step 1: the data the super admin runs it with (blueprint v2, approved 2026-12-20).
--
-- We are the voice provider: calls go straight to telcos and carriers through our own servers (Kamailio, rtpengine,
-- FreeSWITCH, jambonz; step 2). This migration holds what those servers are configured from:
--   trunks        each connection to a telco or carrier: direct telco, licensed local partner, carrier wholesale,
--                 wholesale A–Z or backup carrier
--   rate_decks    what a trunk charges per destination prefix, uploaded from the carrier's spreadsheet, with a start date
--   rates         one buy price per prefix in a deck
--   route_rules   per prefix, how to order the trunks: least cost (default), best quality or a fixed order
--   price_lists   what customers pay (the default list, or a custom list for one customer)
--   prices        one sell price per prefix in a list
--   fx_rates      dated exchange rates, so a naira deck and a dollar price can be compared
--   numbers       every phone number we hold, where it came from and which business uses it
--   limits        each business's channels, calls per second, daily spend cap, countries and price list
--
-- Money is stored in micro-units of the row's own currency (1 = 0.000001), because per-minute prices are fractions of
-- a cent ($0.0049) and floats would drift. Everything except `limits` is platform-only: it names carriers and our
-- costs, which businesses must never see. A business can read its own limits (to show "calls at once: 40") but never
-- change them.
--
-- Numbered 0092: 0088/0089 are the last on main; open PR 99 holds 0085–0086, PR 108 holds 0090, the SMS screens
-- thread 0091. Undo: drop schema voice cascade (nothing else references it yet).

create schema if not exists voice;
grant usage on schema voice to proveandlaunch_app;

create table voice.trunks (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(name) between 2 and 80),
  kind text not null check (kind in ('direct_telco','local_partner','carrier_wholesale','wholesale_az','backup')),
  countries text[] not null default '{}' check (cardinality(countries) <= 250),       -- ISO 3166 alpha-2, or 'ZZ' for the world
  hosts text[] not null default '{}' check (cardinality(hosts) <= 20),                -- their SIP addresses (IP or host[:port])
  auth text not null default 'ip' check (auth in ('ip','digest')),
  username text check (length(username) <= 120),
  secret_ct text check (length(secret_ct) <= 2000),                                    -- digest password, encrypted (vault, bound to the trunk id)
  codecs text[] not null default '{PCMA,PCMU}' check (cardinality(codecs) <= 10),
  channels int not null default 0 check (channels between 0 and 100000),
  status text not null default 'draft' check (status in ('draft','testing','live','paused','retired')),
  note text not null default '' check (length(note) <= 2000),                          -- contract and licence notes
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (name)
);

create table voice.rate_decks (
  id uuid primary key default gen_random_uuid(),
  trunk_id uuid not null references voice.trunks(id),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  starts_at timestamptz not null,
  status text not null default 'pending' check (status in ('pending','live','replaced','rejected')),
  row_count int not null default 0 check (row_count >= 0),
  file_name text not null default '' check (length(file_name) <= 200),
  uploaded_by uuid,
  decided_by uuid,
  created_at timestamptz not null default now(),
  decided_at timestamptz
);
-- At most one live deck per trunk: accepting a new one replaces the old one in the same transaction.
create unique index rate_decks_one_live on voice.rate_decks(trunk_id) where status = 'live';
create index on voice.rate_decks(trunk_id, created_at desc);

create table voice.rates (
  deck_id uuid not null references voice.rate_decks(id) on delete cascade,
  prefix text not null check (prefix ~ '^[0-9]{1,15}$'),
  destination text not null default '' check (length(destination) <= 120),
  cost_micros bigint not null check (cost_micros >= 0 and cost_micros <= 100000000000),
  primary key (deck_id, prefix)
);
-- Longest-prefix lookups read "every prefix of this number", so the prefix itself is indexed on its own too.
create index on voice.rates(prefix);

create table voice.route_rules (
  prefix text primary key check (prefix ~ '^[0-9]{1,15}$'),
  strategy text not null default 'least_cost' check (strategy in ('least_cost','best_quality','fixed')),
  trunk_order uuid[] not null default '{}',     -- for 'fixed': the order to try; trunks not listed come after, by cost
  excluded uuid[] not null default '{}',        -- trunks never used for this prefix
  updated_by uuid,
  updated_at timestamptz not null default now()
);

create table voice.price_lists (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(name) between 2 and 80),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  is_default boolean not null default false,
  created_by uuid,
  created_at timestamptz not null default now(),
  unique (name)
);
-- One default list per currency: a business billed in naira gets the naira default, one billed in dollars the dollar one.
create unique index price_lists_one_default on voice.price_lists(currency) where is_default;

create table voice.prices (
  list_id uuid not null references voice.price_lists(id) on delete cascade,
  prefix text not null check (prefix ~ '^[0-9]{1,15}$'),
  destination text not null default '' check (length(destination) <= 120),
  sell_micros bigint not null check (sell_micros > 0 and sell_micros <= 100000000000),
  updated_by uuid,
  updated_at timestamptz not null default now(),
  primary key (list_id, prefix)
);
create index on voice.prices(prefix);

create table voice.fx_rates (
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  usd_micros bigint not null check (usd_micros > 0),   -- US dollars (in micro-units) for one unit of the currency
  as_of date not null,
  set_by uuid,
  primary key (currency, as_of)
);

create table voice.numbers (
  id uuid primary key default gen_random_uuid(),
  e164 text not null check (e164 ~ '^\+[1-9][0-9]{6,14}$'),
  country text not null check (country ~ '^[A-Z]{2}$'),
  kind text not null check (kind in ('local','mobile','national','toll_free')),
  trunk_id uuid not null references voice.trunks(id),                 -- the supplier the number comes from
  monthly_cost_micros bigint not null default 0 check (monthly_cost_micros >= 0),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  tenant_id uuid references identity.tenants(id),                     -- the business using it, if any
  status text not null default 'free' check (status in ('free','reserved','in_use','porting_in','porting_out','retired')),
  emergency_address boolean not null default false,                   -- an emergency (E911) address is on file where the country needs one
  created_by uuid,
  created_at timestamptz not null default now(),
  check ((status in ('in_use','reserved','porting_out')) = (tenant_id is not null) or status = 'porting_in')
);
-- A number is held once while it's ours.
create unique index numbers_held_once on voice.numbers(e164) where status <> 'retired';
create index on voice.numbers(tenant_id) where tenant_id is not null;
create index on voice.numbers(trunk_id);

create table voice.limits (
  tenant_id uuid primary key references identity.tenants(id),
  channels int not null default 10 check (channels between 0 and 100000),
  calls_per_second int not null default 2 check (calls_per_second between 0 and 1000),
  daily_cap_micros bigint not null default 50000000 check (daily_cap_micros >= 0),   -- in the business's billing currency
  currency text not null default 'USD' check (currency ~ '^[A-Z]{3}$'),
  countries text[] not null default '{}' check (cardinality(countries) <= 250),       -- empty = home country only, set on first use
  price_list_id uuid references voice.price_lists(id),                                 -- null = the default list for its currency
  predictive boolean not null default false,          -- predictive dialing stays off until the super admin checks consent
  premium_blocked boolean not null default true,      -- premium-rate and satellite numbers blocked (toll fraud)
  updated_by uuid,
  updated_at timestamptz not null default now()
);
create index on voice.limits(price_list_id) where price_list_id is not null;

-- ---------- Row-level security ----------
do $$
declare t text;
begin
  foreach t in array array['trunks','rate_decks','rates','route_rules','price_lists','prices','fx_rates','numbers'] loop
    execute format('alter table voice.%I enable row level security', t);
    execute format('alter table voice.%I force row level security', t);
    execute format('create policy platform_only on voice.%I using ((select app.is_platform())) with check ((select app.is_platform()))', t);
  end loop;
end $$;

alter table voice.limits enable row level security;
alter table voice.limits force row level security;
-- The super admin sets limits; a business reads its own and can never write them.
create policy platform_writes on voice.limits using ((select app.is_platform())) with check ((select app.is_platform()));
create policy business_reads_own on voice.limits for select using (tenant_id = (select app.current_tenant()));

grant select, insert, update on voice.trunks, voice.rate_decks, voice.route_rules, voice.price_lists, voice.prices, voice.fx_rates, voice.numbers, voice.limits to proveandlaunch_app;
grant select, insert, delete on voice.rates to proveandlaunch_app;   -- a rejected deck's rows are removed with it
grant delete on voice.prices, voice.route_rules to proveandlaunch_app;  -- a price or rule can be taken off a list
