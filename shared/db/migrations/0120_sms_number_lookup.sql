-- Number lookups (HLR / MNP): route numbers that moved network by the network they are on now (finding IND-024 G10,
-- docs/industry/sms/RULES.md; sms/design/routing-and-failover.md, "Number portability").
--
-- People keep their number when they change network, so a prefix only says where a number started. Until now the
-- gateway routed and costed every Nigerian number by its prefix, so a moved number went down the old network's route,
-- where partners charge differently and some don't deliver at all. A scheduled job now looks up the numbers waiting
-- in campaigns, through a lookup partner, at most a daily cap, and keeps each answer for 30 days. The gateway loads the
-- moved numbers and routes them by their real network.
--
-- What a business pays does not change: it stays the price for the number's prefix, which is what the business saw
-- before sending and what the daily money check recomputes. Lookups are ours, at our cost, like test texts.
--
-- Tables (platform-only, forced RLS):
--   lookup_settings: on/off (off until a lookup partner is switched on), countries, daily cap, days an answer is kept;
--   number_networks: one row per number looked up, with the prefix's network and the real one; moved = both known and
--                    different.
-- Functions: lookup_candidates (scheduled work only) picks numbers to look up; gw_ported_numbers gives the gateway the
-- moved numbers; grant_gateway() adds it.
--
-- Numbered 0120 (0119 test handsets, 0117-0118 PR 121).
-- Undo: drop function messaging.gw_ported_numbers(), messaging.lookup_candidates(int, text[]); drop table
--   messaging.number_networks, messaging.lookup_settings; put messaging.grant_gateway() back from 0119.

create table messaging.lookup_settings (
  id boolean primary key default true check (id),
  enabled boolean not null default false,
  -- Countries whose numbers are looked up: Nigeria to start, where numbers move and network prices differ.
  countries text[] not null default '{NG}' check (array_to_string(countries, ',') ~ '^[A-Z]{2}(,[A-Z]{2}){0,49}$'),
  -- Each lookup costs us the partner's price, so a cap on the day's total.
  daily_cap int not null default 20000 check (daily_cap between 1 and 1000000),
  -- Full numbers are kept, so no longer than a month (S-392): numbers rarely move twice in one.
  keep_days int not null default 30 check (keep_days between 1 and 30),
  -- Lookups paid for today, counted before each partner call (S-390), and the running job's lease so two runs never
  -- look up the same numbers.
  day date not null default current_date,
  day_count int not null default 0,
  run_until timestamptz,
  updated_by uuid,
  updated_at timestamptz not null default now()
);
insert into messaging.lookup_settings default values;

create table messaging.number_networks (
  msisdn bigint primary key check (msisdn between 1000000 and 999999999999999),
  country text not null check (country ~ '^[A-Z]{2}$'),
  prefix_network text not null check (prefix_network ~ '^[a-z0-9_]{1,20}$'),
  -- Null when the partner couldn't tell: the number keeps routing by its prefix.
  network text check (network ~ '^[a-z0-9_]{1,20}$'),
  moved boolean generated always as (network is not null and network <> prefix_network) stored,
  looked_up_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index number_networks_moved on messaging.number_networks(msisdn) where moved;
create index number_networks_expires on messaging.number_networks(expires_at);
create index number_networks_day on messaging.number_networks(looked_up_at);

do $$
declare t text;
begin
  foreach t in array array['lookup_settings','number_networks'] loop
    execute format('alter table messaging.%I enable row level security', t);
    execute format('alter table messaging.%I force row level security', t);
    execute format($p$create policy platform_only on messaging.%I for all
      using ((select app.is_platform())) with check ((select app.is_platform()))$p$, t);
  end loop;
end $$;
grant select, update on messaging.lookup_settings to proveandlaunch_app;
grant select, insert, update, delete on messaging.number_networks to proveandlaunch_app;

-- Numbers still waiting in running or paused campaigns (a scheduled campaign is running with a later start) with no
-- fresh answer, starting with one of the given calling codes (S-393). Scheduled work only: it reads every business's
-- waiting numbers, and returns numbers alone (no business, no campaign). Waiting numbers were checked against the
-- opt-out list when added and are again before they go.
create or replace function messaging.lookup_candidates(p_limit int, p_codes text[])
returns table (msisdn bigint)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not (app.is_platform() and app.current_user_id() = '00000000-0000-0000-0000-000000000000'::uuid) then
    raise exception 'lookup_candidates runs as scheduled work only' using errcode = 'insufficient_privilege';
  end if;
  return query
    select distinct r.msisdn
    from messaging.campaigns c
    join messaging.campaign_recipients r on r.campaign_id = c.id and r.tenant_id = c.tenant_id and r.state = 0
    where c.status in ('running', 'paused')
      and (left(r.msisdn::text, 3) = any(p_codes) or left(r.msisdn::text, 2) = any(p_codes) or left(r.msisdn::text, 1) = any(p_codes))
      and not exists (select 1 from messaging.number_networks n where n.msisdn = r.msisdn and n.expires_at > now())
    limit least(greatest(p_limit, 0), 5000);
end $$;
revoke all on function messaging.lookup_candidates(int, text[]) from public;
grant execute on function messaging.lookup_candidates(int, text[]) to proveandlaunch_app;

-- The moved numbers whose answer is still fresh, for the gateway's routing. Left out when a route to the real network
-- carries only listed sender names (S-388): the sender was checked against the prefix's route when it was accepted,
-- so such a number keeps going by its prefix. At most 2,000,000 rows; the gateway alerts when it gets that many.
create or replace function messaging.gw_ported_numbers()
returns table (msisdn bigint, network text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select n.msisdn, n.network from messaging.number_networks n
  where n.moved and n.expires_at > now()
    and not exists (select 1 from messaging.routes r where r.country = n.country and r.network = n.network and r.sender_mode = 'listed')
  limit 2000000
$$;
revoke all on function messaging.gw_ported_numbers() from public;

-- The gateway's grants, with gw_ported_numbers added, for when its role is made later.
create or replace function messaging.grant_gateway() returns boolean
language plpgsql set search_path = pg_catalog, pg_temp as $$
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
    'messaging.gw_partner_status(jsonb)','messaging.gw_inbound(uuid, text, text, text, text)','messaging.gw_inbound_text(bigint, text)','messaging.gw_resend_due(int)','messaging.gw_error_meaning(text, text)','messaging.gw_tenant_plans()','messaging.gw_resend_still_due(bigint)','messaging.gw_markup_prices()',
    'messaging.gw_may_spend(uuid, bigint)', 'messaging.gw_auto_reply(bigint, text)',
    'messaging.gw_probes_due(int)', 'messaging.gw_probe_sent(bigint, text)', 'messaging.gw_probe_report(uuid, text, text)',
    'messaging.gw_ported_numbers()'] loop
    execute format('grant execute on function %s to proveandlaunch_smsgw', f);
  end loop;
  return true;
end $$;
select messaging.grant_gateway();
