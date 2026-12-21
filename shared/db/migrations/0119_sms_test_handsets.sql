-- Test handsets: catch partners that report "delivered" for texts that never arrive (finding IND-024 G9,
-- docs/industry/sms/RULES.md; designed in sms/design/routing-and-failover.md, quality score).
--
-- Fake delivery reports are a known grey-route trick: a partner answers "delivered" without passing the text on, so
-- the business is charged and the person never gets it, and our delivery figures look fine. Real handsets we own (SIMs
-- on each network, read by a small forwarding app) receive a short test text through each partner on each network a
-- few times a day. The handset tells us when the text arrived; the partner tells us what it claims. A "delivered" that
-- never arrives is a fake, and repeated fakes raise an alert for the super admin.
--
-- Tables (all platform-only, forced RLS):
--   test_handsets: our own SIMs (number, country, network, a label) with a hashed key the forwarding app sends;
--   probe_settings: on/off (off until handsets exist), how often each partner and network is tried, a daily cap;
--   probes: each test text, its partner, the partner's reference, what the partner reported and when the handset
--           saw it, and the verdict the scheduled job gives it.
-- The gateway takes due probes (gw_probes_due), records the partner's reference (gw_probe_sent) and its report
-- (gw_probe_report). The app records the handset's receipt (probe_received) and judges probes (judge_probes).
-- Probe texts are ours, sent at our cost: no business is charged and nothing touches messaging.messages.
--
-- Numbered 0119 (0115 voice, 0116 sender networks, 0117-0118 PR 121).
-- Undo: drop function messaging.gw_probes_due(int), messaging.probe_token(), messaging.gw_probe_sent(bigint, text),
--   messaging.gw_probe_report(uuid, text, text), messaging.probe_received(text, text, text), messaging.judge_probes();
--   drop table messaging.handset_key_misses, messaging.probes, messaging.probe_settings, messaging.test_handsets; put messaging.grant_gateway() back from 0109.

create table messaging.test_handsets (
  id uuid primary key default gen_random_uuid(),
  label text not null check (char_length(label) between 2 and 60),
  msisdn bigint not null unique check (msisdn between 1000000 and 999999999999999),
  country text not null check (country ~ '^[A-Z]{2}$'),
  network text not null check (network ~ '^[a-z0-9_]{1,20}$'),
  -- sha256 of the key the forwarding app sends; the key itself is shown once when made and never stored.
  key_hash bytea not null unique,
  active boolean not null default true,
  -- Set when one of our test texts comes back through this handset's app (S-382): until then the handset gets at most
  -- one test text a day, so a number that isn't ours can't be sent a stream of texts at our cost.
  verified_at timestamptz,
  last_seen_at timestamptz,
  created_by uuid,
  created_at timestamptz not null default now()
);

create table messaging.probe_settings (
  id boolean primary key default true check (id),
  -- Off until the super admin has handsets and turns it on: every probe costs us a partner's price.
  enabled boolean not null default false,
  every_hours int not null default 6 check (every_hours between 1 and 168),
  daily_cap int not null default 200 check (daily_cap between 1 and 5000),
  -- How long a handset may take to see a text before a "delivered" counts as fake.
  wait_minutes int not null default 30 check (wait_minutes between 5 and 240),
  -- Fakes from one partner on one network in a day that raise an alert.
  alert_fakes int not null default 2 check (alert_fakes between 1 and 50),
  -- Sender names for test texts, one picked at random each time so a partner can't spot ours by a fixed name (S-379).
  -- Ones the partners carry for us (networks drop unregistered names, which reads as "lost", not as a fake). One to
  -- five names of 2 to 11 letters, digits or spaces, like any alphanumeric sender.
  senders text[] not null default '{Test}'
    check (array_to_string(senders, ',') ~ '^[A-Za-z0-9 ]{2,11}(,[A-Za-z0-9 ]{2,11}){0,4}$' and array_position(senders, null) is null),
  updated_by uuid,
  updated_at timestamptz not null default now()
);
insert into messaging.probe_settings default values;

create table messaging.probes (
  id bigserial primary key,
  handset_id uuid not null references messaging.test_handsets(id) on delete cascade,
  partner_id uuid not null references messaging.partners(id) on delete cascade,
  -- The code in the test text, matched when the handset forwards what it got. Random, so a partner can't guess it.
  token text not null unique check (token ~ '^[A-Z2-9]{8}$'),
  sender text not null,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  partner_ref text check (char_length(partner_ref) <= 64),
  reported text check (reported in ('delivered','failed','unknown')),
  reported_at timestamptz,
  received_at timestamptz,
  -- The sender the handset saw, when its app says (S-379): a different one means the text went another way, for
  -- example through a SIM box that swaps the name.
  received_from text check (char_length(received_from) <= 20),
  -- ok: arrived (whatever the report said); fake: reported delivered, never arrived; lost: failed or no report, never
  -- arrived; not_sent: the gateway couldn't hand it to the partner; wrong_sender: arrived under another sender name;
  -- late: judged fake, then arrived within two days (a slow partner, not a cheat; S-384).
  verdict text check (verdict in ('ok','fake','lost','not_sent','wrong_sender','late')),
  judged_at timestamptz
);
create index probes_partner_ref on messaging.probes(partner_id, partner_ref) where partner_ref is not null;
create index probes_open on messaging.probes(created_at) where verdict is null;
create index probes_recent on messaging.probes(handset_id, partner_id, created_at desc);
create index on messaging.probes(partner_id);

do $$
declare t text;
begin
  foreach t in array array['test_handsets','probe_settings','probes'] loop
    execute format('alter table messaging.%I enable row level security', t);
    execute format('alter table messaging.%I force row level security', t);
    execute format($p$create policy platform_only on messaging.%I for all
      using ((select app.is_platform())) with check ((select app.is_platform()))$p$, t);
  end loop;
end $$;
-- Wrong keys sent to the handsets' public address, per day (S-381): counted, never stored, and alerted on.
create table messaging.handset_key_misses (
  day date primary key,
  n int not null default 0
);
alter table messaging.handset_key_misses enable row level security;
alter table messaging.handset_key_misses force row level security;
create policy platform_only on messaging.handset_key_misses for all using ((select app.is_platform())) with check ((select app.is_platform()));
grant select on messaging.handset_key_misses to proveandlaunch_app;
grant select, insert, update on messaging.test_handsets, messaging.probe_settings to proveandlaunch_app;
grant select on messaging.probes to proveandlaunch_app;

-- A probe's code: 8 characters without look-alikes (no 0, O, 1, I). Volatile, so every row gets its own. The bytes
-- come from gen_random_uuid (built in, no extension); only its fully random bytes are used (not the version and
-- variant bits in bytes 6 and 8).
create or replace function messaging.probe_token() returns text
language sql volatile set search_path = pg_catalog, pg_temp as $$
  select string_agg(substr('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', 1 + (get_byte(b, i) % 32), 1), '' order by i)
  from (select uuid_send(gen_random_uuid()) b) r, unnest(array[0, 1, 2, 3, 4, 5, 9, 10]) i
$$;
revoke all on function messaging.probe_token() from public;

-- Due probes for the gateway: for each active handset, each active partner on a route to its country and network,
-- one test text when the last one is older than every_hours, within the day's cap. Rows are made here (taken once,
-- ever), so a crash between taking and sending loses one probe, never sends two.
create or replace function messaging.gw_probes_due(p_limit int)
returns table (probe_id bigint, partner_id uuid, msisdn text, country text, network text, sender text, token text)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
#variable_conflict use_column
declare s messaging.probe_settings; v_room int;
begin
  select * into s from messaging.probe_settings;
  if not s.enabled then return; end if;
  -- One gateway at a time decides what is due, so two never both make the same probe.
  perform pg_advisory_xact_lock(hashtextextended('messaging.gw_probes_due', 0));
  select greatest(0, s.daily_cap - count(*)::int) into v_room from messaging.probes where created_at > now() - interval '1 day';
  return query
  with cand as (
    select distinct h.id handset_id, p.id partner_id, h.verified_at
    from messaging.test_handsets h
    join messaging.routes r on r.country = h.country and (r.network = h.network or r.network = '*') and r.tenant_id is null
    join messaging.partners p on p.id = any(r.partner_ids) and p.status = 'active'
    where h.active
      and not exists (select 1 from messaging.probes x where x.handset_id = h.id and x.partner_id = p.id
                      and x.created_at > now() - make_interval(hours => s.every_hours))
      -- Not yet shown to be ours: one test text a day at most, whichever partner (S-382).
      and (h.verified_at is not null or not exists (select 1 from messaging.probes x where x.handset_id = h.id and x.created_at > now() - interval '1 day'))
  ), pairs as (
    select c.handset_id, c.partner_id from (
      select cand.*, row_number() over (partition by cand.handset_id order by random()) rn from cand) c
    where c.verified_at is not null or c.rn = 1
    limit least(greatest(p_limit, 0), 50, v_room)
  ), made as (
    insert into messaging.probes(handset_id, partner_id, token, sender)
    select pairs.handset_id, pairs.partner_id, messaging.probe_token(), s.senders[1 + floor(random() * cardinality(s.senders))::int] from pairs
    returning id, probes.handset_id, probes.partner_id, probes.token, probes.sender
  )
  select m.id, m.partner_id, h.msisdn::text, h.country, h.network, m.sender, m.token
  from made m join messaging.test_handsets h on h.id = m.handset_id;
end $$;
revoke all on function messaging.gw_probes_due(int) from public;

-- The partner took the test text (or didn't: an empty reference marks it not sent).
create or replace function messaging.gw_probe_sent(p_id bigint, p_ref text) returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if p_ref is null or p_ref = '' then
    update messaging.probes set verdict = 'not_sent', judged_at = now() where id = p_id and sent_at is null and verdict is null;
  else
    update messaging.probes set sent_at = now(), partner_ref = left(p_ref, 64) where id = p_id and sent_at is null;
  end if;
end $$;
revoke all on function messaging.gw_probe_sent(bigint, text) from public;

-- The partner's delivery report for a test text. True when it was one (so the gateway stops looking elsewhere).
-- Only the first final word counts, like messages (a partner can't change "failed" to "delivered" later).
create or replace function messaging.gw_probe_report(p_partner uuid, p_ref text, p_state text) returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_id bigint;
begin
  select id into v_id from messaging.probes where partner_id = p_partner and partner_ref = p_ref order by id desc limit 1;
  if v_id is null then return false; end if;
  update messaging.probes set reported = case when p_state in ('delivered','failed') then p_state else 'unknown' end, reported_at = now()
   where id = v_id and (reported is null or reported = 'unknown');
  return true;
end $$;
revoke all on function messaging.gw_probe_report(uuid, text, text) from public;

-- The forwarding app on a handset says it received a text, and from which sender when it can tell. Checked by the
-- handset's key; the text's code names the probe (any 8-character word of the code's letters, so the wording around it
-- can vary, S-379). Answers true when a probe was matched. Runs for the public endpoint, so it reveals nothing else: a
-- wrong key and an unknown code both answer false. A wrong key is counted for the day (S-381).
create or replace function messaging.probe_received(p_key_hash text, p_text text, p_from text) returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_handset uuid; v_tokens text[]; v_id bigint;
begin
  select id into v_handset from messaging.test_handsets where key_hash = decode(p_key_hash, 'hex') and active;
  if v_handset is null then
    insert into messaging.handset_key_misses(day, n) values (current_date, 1) on conflict (day) do update set n = handset_key_misses.n + 1;
    return false;
  end if;
  update messaging.test_handsets set last_seen_at = now() where id = v_handset;
  select array_agg(m[1]) into v_tokens from regexp_matches(upper(coalesce(p_text, '')), '\m([A-HJ-NP-Z2-9]{8})\M', 'g') m;
  if v_tokens is null then return false; end if;
  update messaging.probes set received_at = coalesce(received_at, now()),
         received_from = coalesce(received_from, left(nullif(btrim(p_from), ''), 20))
   where handset_id = v_handset and token = any(v_tokens[1:5]) and created_at > now() - interval '2 days' returning id into v_id;
  if v_id is not null then
    update messaging.test_handsets set verified_at = coalesce(verified_at, now()) where id = v_handset;
  end if;
  return v_id is not null;
end $$;
revoke all on function messaging.probe_received(text, text, text) from public;
grant execute on function messaging.probe_received(text, text, text) to proveandlaunch_app;

-- Gives each open probe its verdict once the wait is over (or at once when it arrived), and returns the partner and
-- network pairs whose fakes in the last day reached the alert level. Scheduled work only (system context).
create or replace function messaging.judge_probes()
returns table (partner_id uuid, partner_name text, country text, network text, fakes int)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
#variable_conflict use_column
declare s messaging.probe_settings;
begin
  if not (app.is_platform() and app.current_user_id() = '00000000-0000-0000-0000-000000000000'::uuid) then
    raise exception 'judge_probes runs as scheduled work only' using errcode = 'insufficient_privilege';
  end if;
  select * into s from messaging.probe_settings;
  -- Arrived after it was judged fake, within the two days a receipt is matched: slow, not a cheat (S-384).
  update messaging.probes set verdict = 'late' where verdict = 'fake' and received_at is not null;
  update messaging.probes p set judged_at = now(), verdict = case
      when p.received_at is not null and p.received_from is not null
           and lower(regexp_replace(p.received_from, '[^A-Za-z0-9]', '', 'g')) <> lower(regexp_replace(p.sender, '[^A-Za-z0-9]', '', 'g')) then 'wrong_sender'
      when p.received_at is not null then 'ok'
      when p.reported = 'delivered' then 'fake'
      else 'lost' end
   where p.verdict is null and p.sent_at is not null
     and (p.received_at is not null or p.sent_at < now() - make_interval(mins => s.wait_minutes));
  -- Taken but never sent (the gateway stopped in between): closed after a day so they don't count as open.
  update messaging.probes set verdict = 'not_sent', judged_at = now() where verdict is null and sent_at is null and created_at < now() - interval '1 day';
  return query
    select p.partner_id, pa.name, h.country, h.network, count(*)::int
    from messaging.probes p join messaging.test_handsets h on h.id = p.handset_id join messaging.partners pa on pa.id = p.partner_id
    where p.verdict in ('fake', 'wrong_sender') and p.judged_at > now() - interval '1 day'
    group by 1, 2, 3, 4 having count(*) >= s.alert_fakes;
end $$;
revoke all on function messaging.judge_probes() from public;
grant execute on function messaging.judge_probes() to proveandlaunch_app;

-- The gateway's grants, with the probe functions added, for when its role is made later.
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
    'messaging.gw_probes_due(int)', 'messaging.gw_probe_sent(bigint, text)', 'messaging.gw_probe_report(uuid, text, text)'] loop
    execute format('grant execute on function %s to proveandlaunch_smsgw', f);
  end loop;
  return true;
end $$;
select messaging.grant_gateway();
