-- Every number's delivery record, and a "stop after the Nth failed text" rule (owner, 23 Dec 2026).
--
-- The owner's words: "there's a database where we store all numbers that deliver or does not deliver", and "if this
-- SMS does not deliver the fifth time, don't send it again, but bill the customer. And I can decide if I want to bill
-- the customer or not". 0094 kept only numbers that had failed, and listed a number after failures on 4 different
-- days over a week. This migration:
--
--  * keeps a row for every number a partner was given, delivered or not: delivered_count and failed_count (all time),
--    first_seen_at, and `failures`, the failed texts since its last delivery. A delivery no longer deletes the row; it
--    sets `failures` back to 0, so the number stays in the book as delivering.
--  * adds reach_settings.min_failures (default 5): a number counts as unreachable after that many failed texts in a
--    row, with no delivery between. Two safeguards stay, and the console says so in plain words:
--      - only failures that say the number itself is dead or barred count (reach_settings.counted_codes, 0094's
--        S-234). A phone that is only switched off comes back as expired, which doesn't count unless the super admin
--        turns that on, so a phone off for a weekend is never listed;
--      - those failures must fall on at least `min_failure_days` different days (now 2 by default, and it can be 1),
--        so one bad hour on a partner, which fails thousands of texts at once, can't list a good number.
--    min_span_days is 1 by default: the first and last counted failure at least a day apart. The count of failed
--    texts is the main rule; days and span are the safeguards.
--  * rebuilds the book from every message still kept (2 years): the learned rows are cleared and the roll-up's
--    cursor goes back to the start, so delivered numbers seen before this change are counted too. Numbers the super
--    admin blocked by hand keep their block. Until the roll-up has caught up (reach_settings.rebuilt), only blocked
--    numbers are skipped, so half-built counts never skip anyone. (When this was written no live business was checked against the list
--    and no gateway was sending, so nothing that was being skipped changes.)
--
-- Whether a checked business is billed for the texts the rule skips is unchanged: reach_businesses.charge_skipped,
-- chosen per business by the super admin (0094).
--
-- Size: one row per number, about 120 bytes with its index, so 2 million numbers take about 250 MB. The database
-- storage screen shows it.
--
-- Numbered 0126: main ends at 0125.
-- Undo: alter table messaging.number_reach drop column failures, drop column delivered_count, drop column
-- failed_count, drop column first_seen_at; alter table messaging.reach_settings drop column min_failures, drop column
-- rebuilt; drop index messaging.number_reach_seen, messaging.number_reach_delivering, and recreate 0094's
-- number_reach_failed and number_reach_blocked; then run 0094's definitions of number_state,
-- roll_number_reach, reach_list, reach_lookup, reach_counts, reach_unblock and reach_forget again, and delete the rows
-- with failure_days = 0 that are not blocked.

-- ---------- The book: every number, delivered or not ----------

alter table messaging.number_reach
  add column failures int not null default 0 check (failures between 0 and 100000),
  add column delivered_count int not null default 0 check (delivered_count >= 0),
  add column failed_count int not null default 0 check (failed_count >= 0),
  add column first_seen_at timestamptz;
-- A row counts failures only while it has failure days, and the other way round.
alter table messaging.number_reach add constraint number_reach_failures_days check ((failures = 0) = (failure_days = 0));
grant select (failures, delivered_count, failed_count, first_seen_at) on messaging.number_reach to proveandlaunch_app;

-- Rows with nothing to remember are kept now (they are the delivering numbers), so the index that found them for
-- deletion goes. The console lists all numbers by when they were last seen, and delivering ones by last delivery.
-- Every index matches its query's order exactly (desc nulls last), or Postgres sorts the whole book for each page.
drop index if exists messaging.number_reach_spent;
drop index if exists messaging.number_reach_failed;
drop index if exists messaging.number_reach_blocked;
create index number_reach_seen on messaging.number_reach(updated_at desc nulls last, msisdn);
create index number_reach_delivering on messaging.number_reach(last_delivered_at desc nulls last, msisdn) where failures = 0 and not blocked;
create index number_reach_failed on messaging.number_reach(last_failed_at desc nulls last, msisdn) where failure_days > 0 and not blocked;
create index number_reach_blocked on messaging.number_reach(blocked_at desc nulls last, msisdn) where blocked;

-- ---------- The rule ----------

alter table messaging.reach_settings
  add column min_failures int not null default 5 check (min_failures between 1 and 100);
-- One day is allowed now: the owner's rule is a count of texts, and the super admin decides how careful to be.
alter table messaging.reach_settings drop constraint if exists reach_settings_min_failure_days_check;
alter table messaging.reach_settings add constraint reach_settings_min_failure_days_check check (min_failure_days between 1 and 30);
alter table messaging.reach_settings alter column min_failure_days set default 2;
-- Failures at least a day apart from first to last (S-432): one bad hour on a partner either side of midnight is two
-- UTC days, and must not list a number on its own.
alter table messaging.reach_settings alter column min_span_days set default 1;
-- Only settings still at 0094's defaults change; anything the super admin chose stays.
update messaging.reach_settings set min_failure_days = 2, min_span_days = 1
 where min_failure_days = 4 and min_span_days = 7 and recheck_days = 90;
-- While the book is rebuilt from the start (below) its counts are incomplete, so nothing learned is skipped until the
-- roll-up has caught up (S-433); numbers blocked by hand are skipped throughout.
alter table messaging.reach_settings add column rebuilt boolean not null default true;
grant update (min_failures) on messaging.reach_settings to proveandlaunch_app;

-- Rebuild from the start (see the header). Blocked rows keep their block and lose only their learned counts.
delete from messaging.number_reach where not blocked;
update messaging.number_reach set failure_days = 0, first_failed_at = null, last_failed_at = null, last_delivered_at = null,
  failures = 0, delivered_count = 0, failed_count = 0, updated_at = now();
update messaging.reach_settings set rolled_to = 'epoch', rolled_id = 0, rebuilt = false;

/*
 * Why a number is not sent to, or null. 'blocked': the super admin blocked it. 'unreachable': at least min_failures
 * counted failures since its last delivery, on at least min_failure_days different days, spread over min_span_days,
 * the last one within recheck_days (numbers get new owners). A one-time code is only skipped for a blocked number.
 * Same signature as 0094, so gw_accept (redefined since, last in 0114) keeps calling it unchanged.
 */
create or replace function messaging.number_state(p_msisdn bigint, p_class text) returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select case when r.blocked then 'blocked'
              when p_class = 'otp' then null
              when not s.rebuilt then null
              when r.failures >= s.min_failures
               and r.failure_days >= s.min_failure_days
               and r.last_failed_at - r.first_failed_at >= make_interval(days => s.min_span_days)
               and r.last_failed_at > now() - make_interval(days => s.recheck_days) then 'unreachable' end
    from messaging.number_reach r, messaging.reach_settings s
   where r.msisdn = p_msisdn
$$;

-- ---------- Learning ----------

create or replace function messaging.roll_number_reach(p_limit int) returns int
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare s messaging.reach_settings; n int; v_to timestamptz; v_id bigint;
begin
  if not (select app.is_platform()) or (select app.is_staff()) then
    raise exception 'roll_number_reach is for the scheduled check' using errcode = 'insufficient_privilege';
  end if;
  if not pg_try_advisory_xact_lock(hashtext('messaging.roll_number_reach')) then return -1; end if;
  select * into s from messaging.reach_settings for update;

  -- One statement with common table expressions and no temporary tables (S-232): this runs as the table owner.
  with batch as (
    -- The next finished messages, more than 15 minutes old so a slow transaction can't be passed (S-235).
    select m.msisdn, m.done_at, m.id, m.status, m.error_code, m.country, m.network
      from messaging.messages m
     where m.status in ('delivered','failed','expired') and m.done_at is not null
       and (m.done_at, m.id) > (s.rolled_to, s.rolled_id) and m.done_at < now() - interval '15 minutes'
     order by m.done_at, m.id
     limit least(greatest(p_limit, 1), 100000)
  ), taken as (
    -- Only messages a partner took: our own skips and refusals say nothing about the number. `counted`: a failure
    -- that says the number itself is dead or barred (S-234), or an expiry when expiries count.
    select b.msisdn, b.done_at, b.status = 'delivered' ok,
           (b.status = 'failed' and b.error_code = any(s.counted_codes)) or (b.status = 'expired' and s.count_expired) counted,
           b.country, b.network
      from batch b
     where exists (select 1 from messaging.message_routes r where r.message_id = b.id and r.partner_ref is not null)
  ), agg as (
    -- Per number: every delivery and failure for the totals; its last delivery in this batch; and its counted
    -- failures after that delivery (all of them if none), as texts and as distinct UTC days.
    select x.msisdn, max(x.country) country, max(x.network) network,
           count(*) filter (where x.ok)::int delivered_n, count(*) filter (where not x.ok)::int failed_n,
           min(x.done_at) first_seen, max(x.done_at) filter (where x.ok) delivered_at,
           count(*) filter (where x.counted and x.after_delivery)::int fail_texts,
           count(distinct (x.done_at at time zone 'UTC')::date) filter (where x.counted and x.after_delivery)::int fail_days,
           min(x.done_at) filter (where x.counted and x.after_delivery) first_fail,
           max(x.done_at) filter (where x.counted and x.after_delivery) last_fail
      from (select t.*, t.done_at > coalesce(max(t.done_at) filter (where t.ok) over (partition by t.msisdn), '-infinity') after_delivery
              from taken t) x
     group by x.msisdn
  ), up as (
    -- Every number goes in the book. For a number already there, a delivery in this batch starts its count again
    -- from the failures after that delivery; otherwise this batch's failures add to it.
    insert into messaging.number_reach as r (msisdn, country, network, failure_days, failures, first_failed_at, last_failed_at,
                                             last_delivered_at, delivered_count, failed_count, first_seen_at)
    select a.msisdn, a.country, a.network, a.fail_days, a.fail_texts, a.first_fail, a.last_fail, a.delivered_at,
           a.delivered_n, a.failed_n, a.first_seen
      from agg a
    on conflict (msisdn) do update set
      country = coalesce(excluded.country, r.country), network = coalesce(excluded.network, r.network),
      failure_days = case when excluded.last_delivered_at is not null then excluded.failure_days
                          when excluded.failure_days = 0 then r.failure_days
                          -- The batch's first failure day is already counted when it is the row's last failure day.
                          else least(r.failure_days + excluded.failure_days
                                 - case when r.last_failed_at is not null
                                         and (r.last_failed_at at time zone 'UTC')::date = (excluded.first_failed_at at time zone 'UTC')::date
                                        then 1 else 0 end, 1000) end,
      failures = case when excluded.last_delivered_at is not null then excluded.failures
                      else least(r.failures + excluded.failures, 100000) end,
      first_failed_at = case when excluded.last_delivered_at is not null then excluded.first_failed_at
                             else coalesce(r.first_failed_at, excluded.first_failed_at) end,
      last_failed_at = case when excluded.last_delivered_at is not null then excluded.last_failed_at
                            else greatest(r.last_failed_at, excluded.last_failed_at) end,
      last_delivered_at = greatest(r.last_delivered_at, excluded.last_delivered_at),
      delivered_count = least(r.delivered_count::bigint + excluded.delivered_count, 2147483647)::int,
      failed_count = least(r.failed_count::bigint + excluded.failed_count, 2147483647)::int,
      first_seen_at = least(r.first_seen_at, excluded.first_seen_at),
      updated_at = now()
    returning 1
  )
  -- The cursor comes from the same statement as the writes, so a message that commits meanwhile can't shift it.
  select (select count(*) from batch), l.done_at, l.id into n, v_to, v_id
    from (select 1) one
    left join lateral (select b.done_at, b.id from batch b order by b.done_at desc, b.id desc limit 1) l on true;
  -- A batch smaller than asked for means it has read up to 15 minutes ago: the book is complete again.
  if n = 0 then
    update messaging.reach_settings set rolled_at = now(), rebuilt = true;
    return 0;
  end if;
  update messaging.reach_settings set rolled_to = v_to, rolled_id = v_id, rolled_at = now(),
    rebuilt = rebuilt or n < least(greatest(p_limit, 1), 100000);
  return n;
end $$;

-- ---------- The super admin's console ----------

/*
 * One page of the book (at most 100 rows). Kinds: 'all' (every number, last seen first), 'delivering' (delivered,
 * no counted failure since), 'unreachable' (skipped now for a checked business), 'watching' (failed, not yet enough)
 * and 'blocked'. Numbers come back with their last three digits hidden, never whole. Signature changed from 0094
 * (more columns), so the old one is dropped first.
 */
-- The console's row for each number in p_ids, in the given order, masked. Internal: only reach_list calls it.
create or replace function messaging.reach_rows(p_ids bigint[])
returns table (number_masked text, country text, network text, failure_days int, failures int, delivered_count int, failed_count int,
               first_seen_at timestamptz, first_failed_at timestamptz, last_failed_at timestamptz, last_delivered_at timestamptz,
               blocked boolean, block_note text, blocked_at timestamptz, state text, ord bigint)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select left(r.msisdn::text, -4) || 'xxxx', r.country, r.network, r.failure_days::int, r.failures, r.delivered_count, r.failed_count,
         r.first_seen_at, r.first_failed_at, r.last_failed_at, r.last_delivered_at, r.blocked, r.block_note, r.blocked_at,
         case when r.blocked then 'blocked'
              when messaging.number_state(r.msisdn, 'marketing') is not null then 'unreachable'
              when r.failures > 0 then 'watching'
              when r.last_delivered_at is not null then 'delivering'
              else 'seen' end,
         i.ord
    from unnest(p_ids) with ordinality i(id, ord) join messaging.number_reach r on r.msisdn = i.id
$$;
revoke all on function messaging.reach_rows(bigint[]) from public;

drop function if exists messaging.reach_list(text, text, int, int);
create function messaging.reach_list(p_kind text, p_country text, p_offset int, p_limit int)
returns table (number_masked text, country text, network text, failure_days int, failures int, delivered_count int, failed_count int,
               first_seen_at timestamptz, first_failed_at timestamptz, last_failed_at timestamptz, last_delivered_at timestamptz,
               blocked boolean, block_note text, blocked_at timestamptz, state text)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v_off int := greatest(coalesce(p_offset, 0), 0); v_lim int := least(greatest(coalesce(p_limit, 50), 1), 100);
begin
  perform messaging.reach_admin();
  -- One query per kind, each ordered exactly like its index, so a page reads 50 rows, not the whole book (S-434).
  -- Four digits hidden (S-436): the book holds every customer number, not only failing ones.
  if p_kind = 'blocked' then
    return query select x.number_masked, x.country, x.network, x.failure_days, x.failures, x.delivered_count, x.failed_count, x.first_seen_at, x.first_failed_at, x.last_failed_at, x.last_delivered_at, x.blocked, x.block_note, x.blocked_at, x.state
      from messaging.reach_rows(array(
      select r.msisdn from messaging.number_reach r where r.blocked and (p_country is null or r.country = p_country)
       order by r.blocked_at desc nulls last, r.msisdn offset v_off limit v_lim)) x order by x.ord;
  elsif p_kind = 'delivering' then
    return query select x.number_masked, x.country, x.network, x.failure_days, x.failures, x.delivered_count, x.failed_count, x.first_seen_at, x.first_failed_at, x.last_failed_at, x.last_delivered_at, x.blocked, x.block_note, x.blocked_at, x.state
      from messaging.reach_rows(array(
      select r.msisdn from messaging.number_reach r
       where r.failures = 0 and not r.blocked and r.last_delivered_at is not null and (p_country is null or r.country = p_country)
       order by r.last_delivered_at desc nulls last, r.msisdn offset v_off limit v_lim)) x order by x.ord;
  elsif p_kind in ('unreachable', 'watching') then
    -- failure_days > 0 and not blocked match the partial index number_reach_failed.
    return query select x.number_masked, x.country, x.network, x.failure_days, x.failures, x.delivered_count, x.failed_count, x.first_seen_at, x.first_failed_at, x.last_failed_at, x.last_delivered_at, x.blocked, x.block_note, x.blocked_at, x.state
      from messaging.reach_rows(array(
      select r.msisdn from messaging.number_reach r
       where r.failure_days > 0 and not r.blocked and (p_country is null or r.country = p_country)
         and (messaging.number_state(r.msisdn, 'marketing') is not null) = (p_kind = 'unreachable')
       order by r.last_failed_at desc nulls last, r.msisdn offset v_off limit v_lim)) x order by x.ord;
  else
    return query select x.number_masked, x.country, x.network, x.failure_days, x.failures, x.delivered_count, x.failed_count, x.first_seen_at, x.first_failed_at, x.last_failed_at, x.last_delivered_at, x.blocked, x.block_note, x.blocked_at, x.state
      from messaging.reach_rows(array(
      select r.msisdn from messaging.number_reach r where (p_country is null or r.country = p_country)
       order by r.updated_at desc nulls last, r.msisdn offset v_off limit v_lim)) x order by x.ord;
  end if;
end $$;
revoke all on function messaging.reach_list(text, text, int, int) from public;
grant execute on function messaging.reach_list(text, text, int, int) to proveandlaunch_app;

-- One number the super admin typed: its whole record. No row when no partner has ever been given it.
drop function if exists messaging.reach_lookup(bigint);
create function messaging.reach_lookup(p_msisdn bigint)
returns table (country text, network text, failure_days int, failures int, delivered_count int, failed_count int, first_seen_at timestamptz,
               first_failed_at timestamptz, last_failed_at timestamptz, last_delivered_at timestamptz, blocked boolean, block_note text,
               blocked_at timestamptz, state text)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
begin
  perform messaging.reach_admin();
  return query
  select r.country, r.network, r.failure_days::int, r.failures, r.delivered_count, r.failed_count, r.first_seen_at, r.first_failed_at,
         r.last_failed_at, r.last_delivered_at, r.blocked, r.block_note, r.blocked_at,
         case when r.blocked then 'blocked'
              when messaging.number_state(r.msisdn, 'marketing') is not null then 'unreachable'
              when r.failures > 0 then 'watching'
              when r.last_delivered_at is not null then 'delivering'
              else 'seen' end
    from messaging.number_reach r where r.msisdn = p_msisdn;
end $$;
revoke all on function messaging.reach_lookup(bigint) from public;
grant execute on function messaging.reach_lookup(bigint) to proveandlaunch_app;

-- How many numbers the book holds, by kind, and when the roll-up last ran.
drop function if exists messaging.reach_counts();
create function messaging.reach_counts()
returns table (total bigint, delivering bigint, unreachable bigint, watching bigint, blocked bigint, rolled_at timestamptz, rolled_to timestamptz)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
begin
  perform messaging.reach_admin();
  return query
  -- The unreachable test written out against one settings row, not a definer call per number (S-434).
  select count(r.msisdn),
         count(*) filter (where not r.blocked and r.failures = 0 and r.last_delivered_at is not null),
         count(*) filter (where not r.blocked and r.failures > 0 and x.live),
         count(*) filter (where not r.blocked and r.failures > 0 and not x.live),
         count(*) filter (where r.blocked),
         s.rolled_at, s.rolled_to
    -- A left join, so an empty book still answers with its zeros and the cursor.
    from messaging.reach_settings s
    left join messaging.number_reach r on true
    left join lateral (select s.rebuilt and r.failures >= s.min_failures and r.failure_days >= s.min_failure_days
                               and r.last_failed_at - r.first_failed_at >= make_interval(days => s.min_span_days)
                               and r.last_failed_at > now() - make_interval(days => s.recheck_days) live) x on true
   group by s.rolled_at, s.rolled_to;
end $$;
revoke all on function messaging.reach_counts() from public;
grant execute on function messaging.reach_counts() to proveandlaunch_app;

-- Unblocks one number. Its delivery record stays; a number that was only ever blocked by hand, never sent to, leaves
-- the book, since there is nothing to remember. True when it was blocked.
create or replace function messaging.reach_unblock(p_msisdn bigint) returns boolean
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare n int;
begin
  perform messaging.reach_admin();
  update messaging.number_reach set blocked = false, block_note = null, blocked_by = null, blocked_at = null, updated_at = now()
   where msisdn = p_msisdn and blocked;
  get diagnostics n = row_count;
  delete from messaging.number_reach
   where msisdn = p_msisdn and not blocked and failure_days = 0 and delivered_count = 0 and failed_count = 0 and first_seen_at is null;
  return n = 1;
end $$;

-- Forgets one number's failures since its last delivery (for example the owner says it works), so it is sent to
-- again. Its totals stay. A blocked number stays blocked. True when it had failures.
create or replace function messaging.reach_forget(p_msisdn bigint) returns boolean
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare n int;
begin
  perform messaging.reach_admin();
  update messaging.number_reach set failure_days = 0, failures = 0, first_failed_at = null, last_failed_at = null, updated_at = now()
   where msisdn = p_msisdn and failure_days > 0;
  get diagnostics n = row_count;
  return n = 1;
end $$;
