-- Country rules from the SMS industry research (docs/industry/sms/RULES.md, checked 21 Dec 2026; findings IND-019,
-- IND-021, IND-022). Owner, 21 Dec 2026: "You have permission to update anything ... keep running until everything is
-- built."
--
--  * promo_hours (IND-019): when marketing may go out, per country and weekday, in the country's own time. Until now
--    only Nigeria's 08:00-20:00 Lagos rule existed, in the gateway's code. A country with rows sends promotions only
--    inside them (a weekday with no row: none that day, as South Africa's Sunday); a country with no rows has no
--    hours. Transactional and OTP texts are never held. The super admin changes them on Console → SMS → Countries.
--  * country_blocks (IND-021): countries we don't send to at all. The US and Canada start blocked: carriers there
--    drop texts from senders without 10DLC, toll-free or short-code registration, which we don't have yet. The super
--    admin can open one later, with a reason.
--  * partners.licence_* (IND-022): which licence each partner holds for which traffic (Nigeria's 2025 international
--    A2P framework: traffic from abroad only through a licensed aggregator), and when it runs out, shown on the console
--    and alerted 30 days before.
--
-- Undo: drop table messaging.promo_hours, messaging.country_blocks; drop function messaging.check_zone(), messaging.check_one_zone();
--   alter table messaging.partners drop column licence_kind, drop column licence_ref, drop column licence_expires;
--   put messaging.gw_config() and messaging.gw_error_meaning() back from 0107.

create or replace function messaging.check_zone() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  -- Raises for a time zone Postgres doesn't know, so the gateway never loads one Java can't read either.
  perform now() at time zone new.zone;
  return new;
end $$;

create table messaging.promo_hours (
  country text not null check (country ~ '^[A-Z]{2}$'),
  zone text not null check (zone ~ '^[A-Za-z]+(/[A-Za-z0-9_+-]+){1,2}$'),
  day smallint not null check (day between 1 and 7),          -- ISO weekday: 1 = Monday, 7 = Sunday
  opens time not null,
  closes time not null,
  updated_by uuid,
  updated_at timestamptz not null default now(),
  primary key (country, day),
  -- Java's LocalTime can't read 24:00 (S-355): the latest closing time is 23:59.
  check (closes > opens and closes < '24:00')
);
-- One time zone per country (S-357): the gateway reads a country's days in one zone.
create or replace function messaging.check_one_zone() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if exists (select 1 from messaging.promo_hours where country = new.country and zone <> new.zone and day <> new.day) then
    raise exception 'one time zone per country' using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger promo_hours_one_zone before insert or update on messaging.promo_hours for each row execute function messaging.check_one_zone();
create trigger promo_hours_zone before insert or update on messaging.promo_hours for each row execute function messaging.check_zone();
alter table messaging.promo_hours enable row level security;
alter table messaging.promo_hours force row level security;
create policy platform_only on messaging.promo_hours using ((select app.is_platform())) with check ((select app.is_platform()));
grant select, insert, update, delete on messaging.promo_hours to proveandlaunch_app;

-- Nigeria: 08:00-20:00 every day (NCC direction), as before. South Africa (CPA s.12): weekdays 08:00-20:00,
-- Saturdays 09:00-13:00, never on Sundays (public holidays are not in this table yet: see the RULES file).
-- US and Canada are blocked below; their hours are here for when they open: 11:00-20:00 New York time is inside
-- 08:00-21:00 local everywhere on the mainland and Florida's 20:00 end.
insert into messaging.promo_hours(country, zone, day, opens, closes)
select 'NG', 'Africa/Lagos', d::smallint, '08:00'::time, '20:00'::time from generate_series(1, 7) d
union all select 'ZA', 'Africa/Johannesburg', d::smallint, '08:00', '20:00' from generate_series(1, 5) d
union all select 'ZA', 'Africa/Johannesburg', 6::smallint, '09:00', '13:00'
union all select 'US', 'America/New_York', d::smallint, '11:00', '20:00' from generate_series(1, 7) d
union all select 'CA', 'America/Toronto', d::smallint, '11:00', '20:00' from generate_series(1, 7) d;

create table messaging.country_blocks (
  country text primary key check (country ~ '^[A-Z]{2}$'),
  reason text not null check (char_length(reason) between 3 and 300),
  blocked_by uuid,
  blocked_at timestamptz not null default now()
);
alter table messaging.country_blocks enable row level security;
alter table messaging.country_blocks force row level security;
create policy platform_only on messaging.country_blocks using ((select app.is_platform())) with check ((select app.is_platform()));
grant select, insert, update (reason, blocked_by, blocked_at), delete on messaging.country_blocks to proveandlaunch_app;
insert into messaging.country_blocks(country, reason) values
  ('US', 'Carriers block texts from unregistered senders (10DLC, toll-free or short code needed).'),
  ('CA', 'Carriers block texts from unregistered senders (10DLC, toll-free or short code needed).');

alter table messaging.partners
  add column licence_kind text not null default 'unknown'
    check (licence_kind in ('unknown', 'network', 'domestic_aggregator', 'international_aggregator', 'other')),
  add column licence_ref text check (char_length(licence_ref) <= 100),
  add column licence_expires date;
grant select (licence_kind, licence_ref, licence_expires), insert (licence_kind, licence_ref, licence_expires),
  update (licence_kind, licence_ref, licence_expires) on messaging.partners to proveandlaunch_app;

-- As 0107, plus promotion hours and blocked countries.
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
        'http', http_profile,
        -- Changes whenever the partner or its password changes, so the gateway reconnects with a rotated password (S-049).
        'version', (extract(epoch from updated_at) * 1000000)::bigint::text))
        from messaging.partners where status <> 'paused'), '[]'),
    'content_rules', coalesce((select jsonb_agg(jsonb_build_object('country', country, 'network', network, 'applies_to', applies_to,
        'pattern', pattern, 'action', action, 'reason', reason)) from messaging.content_rules), '[]'),
    'protected_senders', coalesce((select jsonb_agg(jsonb_build_object('sender', sender_lower, 'owner', owner_tenant_id))
        from messaging.protected_senders), '[]'),
    'partner_prices', coalesce((select jsonb_agg(jsonb_build_object('partner', partner_id, 'country', country, 'network', network,
        'class', class, 'cost', cost_milli_minor))
        from (select distinct on (partner_id, country, network, class) partner_id, country, network, class, cost_milli_minor
                from messaging.partner_prices where starts_at <= now()
               order by partner_id, country, network, class, starts_at desc) pp), '[]'),
    'promo_hours', coalesce((select jsonb_agg(jsonb_build_object('country', country, 'zone', zone, 'day', day,
        'opens', to_char(opens, 'HH24:MI'), 'closes', to_char(closes, 'HH24:MI'))) from messaging.promo_hours), '[]'),
    'blocked_countries', coalesce((select jsonb_agg(country) from messaging.country_blocks), '[]'))
$$;

-- As 0107, plus country_blocked: the country was blocked after the message was accepted (S-356, Gateway.COUNTRY_BLOCKED).
create or replace function messaging.gw_error_meaning(p_code text, p_status text) returns text
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case
    when p_code is null then case p_status
      when 'expired' then 'It wasn''t sent before its validity ran out.'
      when 'unknown' then 'The network never confirmed whether it arrived.'
      when 'failed' then 'The network couldn''t deliver it.'
      when 'rejected' then 'It was refused before sending.'
      else null end
    when p_code = 'skipped:unreachable' then 'Not sent: texts to this number haven''t arrived on several recent days, so it was skipped to save the cost.'
    when p_code = 'country_blocked' then 'Not sent: we stopped sending to this country after it was accepted. Contact support about the charge.'
    when p_code = 'held_refused' then 'Our team reviewed this held message and didn''t send it.'
    when p_code = 'text_unreadable' then 'It couldn''t be sent because its stored text couldn''t be read. Contact support.'
    when p_code = 'restart' then 'Our service restarted while handing it over, so we can''t tell whether it left. It won''t be sent again.'
    when p_code = '1025' then 'The number is on the Do-Not-Disturb list, which blocks promotional texts.'
    when p_code = '1026' then 'The text or sender name matched a blocked word.'
    when p_code = '1027' then 'There weren''t enough credits to send it.'
    when p_code = '1040' then 'There is no route to this number''s country or network yet. Contact support.'
    when p_code = '1041' then 'Every route to this network was busy. Try again in a few minutes.'
    when p_code = '1042' then 'Only part of this long message went out.'
    when p_code = '1043' then 'The network refused this message. Check the number and the text, then try again.'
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

