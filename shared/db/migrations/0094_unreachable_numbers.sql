-- Numbers that never receive texts, and the per-business switch that stops us sending to them (owner, 20 Dec 2026).
--
-- The owner's case: a business sends to 2 million Nigerian numbers four times a month, and a large share of those
-- numbers never receive anything (discontinued, barred, blocked). Every one of those texts still costs us a partner
-- fee. The owner asked for one platform list, kept by the super admin, of numbers that never receive texts, and for a
-- business's texts to be checked against it so a listed number is never handed to a partner. The check is optional
-- per business, and so is charging for the texts it skips: a bank can be offered the saving ("we will save you 3
-- million in SMS wastage", so its skipped texts are free), while other businesses are charged as usual and the
-- saving is ours. The owner (voice, 20 Dec 2026): "do that database very well".
--
--  * number_reach: one row per number that has failed, or that the super admin blocked. Learned from every
--    business's traffic by roll_number_reach (the scheduled check), so the list grows from real delivery results:
--    a number counts as unreachable after failures on at least `min_failure_days` different days, spread over at
--    least `min_span_days`, with no delivery since. Counting days, not messages, means one bad hour on a partner or a
--    network (thousands of failures at once) adds at most one day to each number, so an outage can't fill the list.
--    Any later delivery takes the number off at once. A number is let through again `recheck_days` after its last
--    failure (numbers are recycled to new owners); one more failure puts it back.
--  * reach_settings: those thresholds and the roll-up's cursor (one platform row).
--  * reach_businesses: which businesses are checked, and whether their skipped texts are charged. Only the super
--    admin sets it (platform-only), so no business can turn the saving on for itself.
--  * gw_accept: for a checked business, a listed number is accepted (the business gets its message id as usual),
--    saved as rejected with error code skipped:unreachable (blocked numbers too: the business isn't told the super
--    admin blocked it), and never queued, so it can never
--    reach a partner. Charged at the normal price, or at nothing with the price it would have cost kept in
--    messages.waived_ucr, so the saving can be shown to the business exactly. The status change fires the usual
--    webhook, and the gateway sends an SMPP receipt, so customers' systems keep reconciling.
--
-- Privacy: the list holds full numbers (bigint, as messages do), platform-only behind row-level security, and the app
-- role can't read the number column at all: the console lists numbers with their last three digits hidden, and looks
-- one up only when the super admin types it (reach_lookup). The list says only that texts didn't arrive, never who
-- sent them or what they said.
--
-- Numbered 0094: 0091 is the last on main, 0092 is the voice network pull request (110) and 0093 is spam words
-- (pull request 113). This migration needs 0093 first: its gw_accept keeps 0093's spam flag (a spam text is charged
-- and finished as undelivered, and is never skipped, since the business caused it, so it is never free).
-- Undo: alter table messaging.messages drop column waived_ucr; drop index messaging.messages_reach_roll; drop tables
-- messaging.number_reach, messaging.reach_settings, messaging.reach_businesses; drop functions messaging.number_state,
-- roll_number_reach, reach_admin, reach_list, reach_lookup, reach_counts, reach_block, reach_unblock, reach_forget,
-- reach_savings, my_reach_setting; drop index messaging.messages_skipped; and re-run messaging.gw_accept from
-- 0093_sms_spam_words.sql and messaging.gw_accepted and messaging.gw_error_meaning from 0085_messaging.sql. (Messages already skipped stay rejected with their skipped:* code, which the old
-- gw_error_meaning explains as "It couldn't be sent".)

-- ---------- The list ----------

create table messaging.number_reach (
  msisdn bigint primary key check (msisdn between 1000000 and 999999999999999),   -- E.164 digits, no plus
  -- Where the number was last seen, for the console's filters (null for a number only ever blocked by hand).
  country text check (country ~ '^[A-Z]{2}$'),
  network text check (network ~ '^[a-z0-9_]{1,20}$'),
  -- Different UTC days with a failure since the last delivery (or ever).
  failure_days smallint not null default 0 check (failure_days between 0 and 1000),
  first_failed_at timestamptz,
  last_failed_at timestamptz,
  last_delivered_at timestamptz,
  -- Blocked by the super admin: never sent for a checked business, whatever its delivery history.
  blocked boolean not null default false,
  block_note text check (char_length(block_note) <= 200),
  blocked_by uuid,
  blocked_at timestamptz,
  updated_at timestamptz not null default now(),
  check ((failure_days = 0) = (first_failed_at is null) and (first_failed_at is null) = (last_failed_at is null)),
  check (first_failed_at is null or first_failed_at <= last_failed_at),
  check (blocked = (blocked_at is not null))
);
-- The console's lists: learned numbers by last failure, blocked numbers by when they were blocked.
create index number_reach_failed on messaging.number_reach(last_failed_at desc) where failure_days > 0;
create index number_reach_blocked on messaging.number_reach(blocked_at desc) where blocked;
create index number_reach_spent on messaging.number_reach(msisdn) where failure_days = 0 and not blocked;
alter table messaging.number_reach enable row level security;
alter table messaging.number_reach force row level security;
create policy platform_only on messaging.number_reach using ((select app.is_platform())) with check ((select app.is_platform()));
-- Every column but the number itself: the app reads the list only through reach_list / reach_lookup, which hide it.
-- Writes go through the definer functions below, so there is no insert, update or delete grant.
grant select (country, network, failure_days, first_failed_at, last_failed_at, last_delivered_at, blocked, block_note, blocked_by,
              blocked_at, updated_at) on messaging.number_reach to proveandlaunch_app;

-- When a number counts as unreachable, and how far the roll-up has read (one platform row).
create table messaging.reach_settings (
  id boolean primary key default true check (id),
  min_failure_days int not null default 4 check (min_failure_days between 2 and 30),
  min_span_days int not null default 7 check (min_span_days between 0 and 180),
  recheck_days int not null default 90 check (recheck_days between 7 and 365),
  -- A text that expired unanswered usually means a phone off or out of coverage, or a partner that stopped sending
  -- reports. Off by default (security review S-234): one partner going quiet must not fill the shared list. The super
  -- admin can turn it on where dead numbers come back as expired rather than undelivered.
  count_expired boolean not null default false,
  -- Which undelivered codes count (S-234): only those that say something about the number itself (not in use,
  -- barred, can't receive texts). A refused sender name, a content refusal or a network fault says nothing about the
  -- number, so a business sending with a bad sender name can't put good numbers on everyone's list.
  counted_codes text[] not null default '{dlr:1,dlr:9,dlr:11,dlr:13}'
    check (cardinality(counted_codes) between 1 and 50),
  -- The roll-up's cursor: the last message read, by (done_at, id). Starts at the beginning, so history counts.
  rolled_to timestamptz not null default 'epoch',
  rolled_id bigint not null default 0,
  rolled_at timestamptz,
  updated_by uuid,
  updated_at timestamptz not null default now(),
  check (min_span_days < recheck_days)
);
insert into messaging.reach_settings default values;
alter table messaging.reach_settings enable row level security;
alter table messaging.reach_settings force row level security;
create policy platform_only on messaging.reach_settings using ((select app.is_platform())) with check ((select app.is_platform()));
-- The cursor moves only inside roll_number_reach.
grant select, update (min_failure_days, min_span_days, recheck_days, count_expired, counted_codes, updated_by, updated_at)
  on messaging.reach_settings to proveandlaunch_app;

-- Businesses whose texts are checked against the list. No row = not checked (the default for everyone).
create table messaging.reach_businesses (
  tenant_id uuid primary key references identity.tenants(id) on delete cascade,
  -- Whether a skipped text is still charged at its normal price (true) or free (false: the business keeps the saving).
  charge_skipped boolean not null,
  note text check (char_length(note) <= 300),
  updated_by uuid,
  updated_at timestamptz not null default now()
);
alter table messaging.reach_businesses enable row level security;
alter table messaging.reach_businesses force row level security;
-- Platform-only, like transactional_businesses: a business reads its own setting through my_reach_setting().
create policy platform_only on messaging.reach_businesses using ((select app.is_platform())) with check ((select app.is_platform()));
grant select, insert, update (charge_skipped, note, updated_by, updated_at), delete on messaging.reach_businesses to proveandlaunch_app;

-- What a skipped, uncharged text would have cost: the saving the business is shown. Null on every other message.
alter table messaging.messages add column waived_ucr bigint check (waived_ucr >= 0);
-- The roll-up reads finished messages in the order they finished, a batch at a time.
create index messages_reach_roll on messaging.messages(done_at, id) where status in ('delivered','failed','expired');
-- The savings report reads only skipped messages.
create index messages_skipped on messaging.messages(tenant_id, accepted_at) where status = 'rejected' and error_code like 'skipped:%';

-- ---------- The check ----------

/*
 * Why a number is not sent to, or null: 'blocked' (the super admin blocked it) or 'unreachable' (failures on enough
 * different days, over enough time, with no delivery since, and the last failure recent enough). Used inside
 * gw_accept for businesses that are checked; one primary-key read.
 */
-- p_class: a one-time code is only ever skipped when the super admin blocked the number by hand (S-234): a code someone
-- is waiting for must not be lost to a learned guess.
-- The console asks with class 'marketing' (the plain rule); gw_accept passes the text's own class.
create or replace function messaging.number_state(p_msisdn bigint, p_class text) returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select case when r.blocked then 'blocked'
              when p_class = 'otp' then null
              when r.failure_days >= s.min_failure_days
               and r.last_failed_at - r.first_failed_at >= make_interval(days => s.min_span_days)
               and r.last_failed_at > now() - make_interval(days => s.recheck_days) then 'unreachable' end
    from messaging.number_reach r, messaging.reach_settings s
   where r.msisdn = p_msisdn
$$;
revoke all on function messaging.number_state(bigint, text) from public;

-- The 0085 acceptance, plus the check against the list for businesses that have it (marked "Unreachable numbers").
create or replace function messaging.gw_accept(p_door text, p_cred uuid, p_items jsonb) returns jsonb
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_tenant uuid; v_classes text[]; v_status text; v_test boolean := false; v_why text;
  v_n int; v_total bigint := 0; v_parts int := 0; v_prices bigint[] := '{}'; v_price bigint;
  v_carry bigint; v_avail bigint; v_new bigint; v_ids bigint[]; v_spam bigint[];
  -- Unreachable numbers: whether this business is checked, whether skipped texts are charged, and per item why it
  -- was skipped (null = sent) and what a free skip would have cost.
  v_check boolean := false; v_charge_skipped boolean := true; v_skips text[] := '{}'; v_skip text; v_waived bigint[] := '{}';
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

  -- Unreachable numbers: one read per call, not per item.
  select true, b.charge_skipped into v_check, v_charge_skipped from messaging.reach_businesses b where b.tenant_id = v_tenant;
  v_check := coalesce(v_check, false);
  v_charge_skipped := coalesce(v_charge_skipped, true);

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
    -- Every other rule still applies to a skipped number (a bad sender or no price is refused, not skipped), so a
    -- business can't use the list to learn which numbers are unreachable without a message it could really send.
    -- A spam text (0093) is never skipped: it is charged and finished as undelivered whatever the number, because
    -- the business caused it, so the free skip must not reach it.
    -- A test key never checks (S-233, see below). A business is told only "unreachable", never whether the super admin
    -- blocked the number by hand (S-238): that difference stays on the console.
    v_skip := case when v_check and not v_test and not coalesce((it->>'spam')::boolean, false)
                    and messaging.number_state((it->>'msisdn')::bigint, it->>'class') is not null then 'unreachable' end;
    v_skips := v_skips || v_skip;
    if v_skip is not null and not v_charge_skipped then
      -- Free: nothing charged, and the price it would have cost kept as the business's saving.
      v_waived := v_waived || v_price;
      v_price := 0;
    else
      v_waived := v_waived || null::bigint;
      v_parts := v_parts + (it->>'parts')::int;
    end if;
    v_prices := v_prices || v_price;
    v_total := v_total + v_price;
    i := i + 1;
  end loop;

  -- Test keys run every check, then stop: nothing saved, nothing charged. They never say whether a number is on the
  -- list (S-233): a test key costs nothing, so it would let a business read the platform's list for free. The prices
  -- they show are the prices a live send would pay.
  if v_test then
    return jsonb_build_object('ok', true, 'test', true, 'ids', '[]'::jsonb, 'prices', to_jsonb(v_prices),
                              'skipped', to_jsonb(v_skips));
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
                                   parts, encoding, status, wants_receipt, price_ucr, waived_ucr, release_at, expires_at)
    select v_tenant, v->>'ref', p_door, case when p_door = 'smpp' then p_cred end, case when p_door = 'http' then p_cred end,
           case when p_door = 'web' then p_cred end,
           nullif(v->>'customer_ref', ''), case when p_door = 'http' then nullif(v->>'report_url', '') end, v->>'sender', (v->>'msisdn')::bigint, v->>'country', v->>'network', v->>'class',
           (v->>'parts')::smallint, v->>'encoding',
           -- Held by a content rule (finding S-033): saved as held, so a restart can never send it unreviewed.
           -- A skipped number is saved as queued here and settled just below, in this same transaction.
           case when v_skips[ord] is not null then 'queued'
                when coalesce((v->>'held')::boolean, false) then 'held'
                when coalesce((v->>'release_at')::timestamptz, now()) > now() then 'scheduled' else 'queued' end,
           coalesce((v->>'receipt')::boolean, true),
           v_prices[ord], v_waived[ord], coalesce((v->>'release_at')::timestamptz, now()), (v->>'expires_at')::timestamptz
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

  -- Skipped numbers end here: rejected before sending, never queued, so no gateway can claim them (gw_claim takes
  -- only queued or scheduled). An update rather than an insert as rejected, so the queue_webhook trigger sends the
  -- business its usual report. The text is kept like any other, so a skipped message can still be retried by hand.
  if array_position(v_skips, 'unreachable') is not null then
    update messaging.messages m set status = 'rejected', error_code = 'skipped:' || v_skips[x.ord], done_at = now()
      from unnest(v_ids) with ordinality x(id, ord)
     where m.id = x.id and v_skips[x.ord] is not null;
  end if;

  -- Spam words (0093, unchanged): charged like any other message, then finished at once as undelivered with the
  -- blocked-word code, in the same transaction, so nothing can ever claim and send it.
  select array_agg(v_ids[e.ord]) into v_spam
    from jsonb_array_elements(p_items) with ordinality e(value, ord)
   where coalesce((e.value->>'spam')::boolean, false);
  if v_spam is not null then
    update messaging.messages set status = 'failed', error_code = '1026', done_at = now()
     where id = any(v_spam) and tenant_id = v_tenant;
  end if;

  return jsonb_build_object('ok', true, 'ids', to_jsonb(v_ids), 'prices', to_jsonb(v_prices), 'skipped', to_jsonb(v_skips),
                            'stopped', coalesce(to_jsonb(v_spam), '[]'::jsonb));
exception
  when invalid_text_representation or numeric_value_out_of_range or check_violation or not_null_violation
       or invalid_datetime_format or datetime_field_overflow then
    return jsonb_build_object('ok', false, 'code', 'bad_item');
  when unique_violation then
    -- A ref already saved: refuse rather than save twice. When the gateway retries a save whose answer it lost, it
    -- asks gw_accepted for the first result instead of charging again (finding S-031).
    return jsonb_build_object('ok', false, 'code', 'duplicate');
end $$;

-- The 0085 lost-answer lookup, now also saying whether the message was skipped, so a retried save that turns out to
-- be skipped is never queued by the gateway.
create or replace function messaging.gw_accepted(p_door text, p_cred uuid, p_ref text) returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce((select jsonb_build_object('ok', true, 'ids', jsonb_build_array(m.id), 'prices', jsonb_build_array(m.price_ucr),
            'skipped', jsonb_build_array(case when m.error_code like 'skipped:%' then substr(m.error_code, 9) end))
     from messaging.messages m
    where m.ref = p_ref and m.door = p_door
      and ((p_door = 'smpp' and m.login_id = p_cred) or (p_door = 'http' and m.api_key_id = p_cred)
           -- A campaign number taken again after a restart (its ref is fixed): the first acceptance stands.
           or (p_door = 'web' and m.campaign_id = p_cred))),
    jsonb_build_object('ok', false, 'code', 'not_found'))
$$;

-- The 0085 meanings, plus the two skipped codes.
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

-- ---------- Learning the list (the scheduled check) ----------

/*
 * Reads up to p_limit messages that finished since the last run (oldest first, by done_at then id) and updates the
 * list. Only messages a partner took count (partner reference recorded): a text that expired in our own queue, that
 * no partner would take, or that we skipped says nothing about the number. Rejected and unknown never count. Per
 * number, a delivery wipes its failures (and the number leaves the list unless blocked); a failure adds its UTC day
 * if that day isn't counted already. Messages that finished in the last 2 minutes wait for the next run, so a
 * transaction still committing isn't passed by the cursor. Returns how many messages it read; -1 when another run
 * holds the lock. System context only (the scheduled check), never a person's session.
 */
create or replace function messaging.roll_number_reach(p_limit int) returns int
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare s messaging.reach_settings; n int; v_to timestamptz; v_id bigint;
begin
  if not (select app.is_platform()) or (select app.is_staff()) then
    raise exception 'roll_number_reach is for the scheduled check' using errcode = 'insufficient_privilege';
  end if;
  if not pg_try_advisory_xact_lock(hashtext('messaging.roll_number_reach')) then return -1; end if;
  select * into s from messaging.reach_settings for update;

  -- One statement, no temporary tables (security review S-232): this function runs as the table owner, and a temp
  -- table that another role made first on the same pooled connection would be used in its place, with any trigger on
  -- it running as the owner. Common table expressions can't be swapped from outside.
  with batch as (
    -- The next messages in finishing order. Fifteen minutes back, not now: done_at is the finishing transaction's start
    -- time, so a slow transaction can commit well after it (S-235); reading too early would pass it for good.
    select m.msisdn, m.done_at, m.id, m.status, m.error_code, m.country, m.network
      from messaging.messages m
     where m.status in ('delivered','failed','expired') and m.done_at is not null
       and (m.done_at, m.id) > (s.rolled_to, s.rolled_id) and m.done_at < now() - interval '15 minutes'
     order by m.done_at, m.id
     limit least(greatest(p_limit, 1), 100000)
  ), taken as (
    -- Only messages a partner took, and only results that say something about the number (S-234): a delivery, an
    -- undelivered code on the counted list, or an expiry when expiries count.
    select b.msisdn, b.done_at, b.status = 'delivered' ok, b.country, b.network
      from batch b
     where exists (select 1 from messaging.message_routes r where r.message_id = b.id and r.partner_ref is not null)
       and (b.status = 'delivered'
            or (b.status = 'failed' and b.error_code = any(s.counted_codes))
            or (b.status = 'expired' and s.count_expired))
  ), agg as (
    -- Per number: its last delivery in this batch, and its failures after that delivery (all of them if none), as
    -- distinct UTC days, so one bad hour counts once.
    select x.msisdn, max(x.country) country, max(x.network) network, max(x.done_at) filter (where x.ok) delivered_at,
           count(distinct (x.done_at at time zone 'UTC')::date) filter (where not x.ok and x.after_delivery)::int fail_days,
           min(x.done_at) filter (where not x.ok and x.after_delivery) first_fail,
           max(x.done_at) filter (where not x.ok and x.after_delivery) last_fail
      from (select t.*, t.done_at > coalesce(max(t.done_at) filter (where t.ok) over (partition by t.msisdn), '-infinity') after_delivery
              from taken t) x
     group by x.msisdn
  ), upd as (
    -- Numbers already on the list.
    update messaging.number_reach r set
      country = coalesce(a.country, r.country), network = coalesce(a.network, r.network),
      failure_days = case when a.delivered_at is not null then a.fail_days
                          when a.fail_days = 0 then r.failure_days
                          -- The batch's first failure day is already counted when it is the row's last failure day.
                          else least(r.failure_days + a.fail_days
                                 - case when r.last_failed_at is not null
                                         and (r.last_failed_at at time zone 'UTC')::date = (a.first_fail at time zone 'UTC')::date then 1 else 0 end, 1000) end,
      first_failed_at = case when a.delivered_at is not null then a.first_fail else coalesce(r.first_failed_at, a.first_fail) end,
      last_failed_at = case when a.delivered_at is not null then a.last_fail else greatest(r.last_failed_at, a.last_fail) end,
      last_delivered_at = greatest(r.last_delivered_at, a.delivered_at),
      updated_at = now()
      from agg a
     where a.msisdn = r.msisdn
    returning r.msisdn
  ), ins as (
    -- New numbers, only when they failed (a number that only delivers is never stored). A number already on the list
    -- conflicts and is left to the update above.
    insert into messaging.number_reach(msisdn, country, network, failure_days, first_failed_at, last_failed_at, last_delivered_at)
    select a.msisdn, a.country, a.network, a.fail_days, a.first_fail, a.last_fail, a.delivered_at
      from agg a where a.fail_days > 0
    on conflict (msisdn) do nothing
    returning msisdn
  )
  select (select count(*) from batch), l.done_at, l.id into n, v_to, v_id
    from (select 1) one
    left join lateral (select b.done_at, b.id from batch b order by b.done_at desc, b.id desc limit 1) l on true;

  if n = 0 then
    update messaging.reach_settings set rolled_at = now();
    return 0;
  end if;
  -- A delivered number that isn't blocked leaves the list: nothing left to remember. A separate statement, because the
  -- update above must land first; the partial index keeps it to the few rows a delivery just reset.
  delete from messaging.number_reach r where r.failure_days = 0 and not r.blocked;

  update messaging.reach_settings set rolled_to = v_to, rolled_id = v_id, rolled_at = now();
  return n;
end $$;
revoke all on function messaging.roll_number_reach(int) from public;
grant execute on function messaging.roll_number_reach(int) to proveandlaunch_app;

-- ---------- The super admin's console ----------

-- Refuses anything but the super admin (a platform session). These functions are definers, which pass row-level
-- security, so this check is what keeps a business session out.
create or replace function messaging.reach_admin() returns void
language plpgsql stable set search_path = pg_catalog, pg_temp as $$
begin
  if not (select app.is_platform()) then
    raise exception 'the number list is for the super admin' using errcode = 'insufficient_privilege';
  end if;
end $$;
revoke all on function messaging.reach_admin() from public;

/*
 * One page of the list (at most 100 rows), newest first: 'unreachable' (counted as unreachable now), 'watching'
 * (failed, not yet enough to count), 'blocked'. Numbers come back with their last three digits hidden, never whole.
 */
create or replace function messaging.reach_list(p_kind text, p_country text, p_offset int, p_limit int)
returns table (number_masked text, country text, network text, failure_days int, first_failed_at timestamptz, last_failed_at timestamptz,
               last_delivered_at timestamptz, blocked boolean, block_note text, blocked_at timestamptz, state text)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
begin
  perform messaging.reach_admin();
  if p_kind = 'blocked' then
    return query
    select left(r.msisdn::text, -3) || 'xxx', r.country, r.network, r.failure_days::int, r.first_failed_at, r.last_failed_at,
           r.last_delivered_at, r.blocked, r.block_note, r.blocked_at, 'blocked'::text
      from messaging.number_reach r
     where r.blocked and (p_country is null or r.country = p_country)
     order by r.blocked_at desc, r.msisdn
     offset greatest(coalesce(p_offset, 0), 0) limit least(greatest(coalesce(p_limit, 50), 1), 100);
  else
    return query
    select left(r.msisdn::text, -3) || 'xxx', r.country, r.network, r.failure_days::int, r.first_failed_at, r.last_failed_at,
           r.last_delivered_at, r.blocked, r.block_note, r.blocked_at, coalesce(messaging.number_state(r.msisdn, 'marketing'), 'watching')
      from messaging.number_reach r
     where r.failure_days > 0 and not r.blocked and (p_country is null or r.country = p_country)
       and (messaging.number_state(r.msisdn, 'marketing') is not null) = (p_kind = 'unreachable')
     order by r.last_failed_at desc, r.msisdn
     offset greatest(coalesce(p_offset, 0), 0) limit least(greatest(coalesce(p_limit, 50), 1), 100);
  end if;
end $$;
revoke all on function messaging.reach_list(text, text, int, int) from public;
grant execute on function messaging.reach_list(text, text, int, int) to proveandlaunch_app;

-- One number the super admin typed: its history and whether it is sent to now. No row when it has never failed.
create or replace function messaging.reach_lookup(p_msisdn bigint)
returns table (country text, network text, failure_days int, first_failed_at timestamptz, last_failed_at timestamptz,
               last_delivered_at timestamptz, blocked boolean, block_note text, blocked_at timestamptz, state text)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
begin
  perform messaging.reach_admin();
  return query select r.country, r.network, r.failure_days::int, r.first_failed_at, r.last_failed_at, r.last_delivered_at, r.blocked,
                      r.block_note, r.blocked_at, coalesce(messaging.number_state(r.msisdn, 'marketing'), 'watching')
                 from messaging.number_reach r where r.msisdn = p_msisdn;
end $$;
revoke all on function messaging.reach_lookup(bigint) from public;
grant execute on function messaging.reach_lookup(bigint) to proveandlaunch_app;

-- How many numbers are on the list now, by kind, and when the roll-up last ran.
create or replace function messaging.reach_counts()
returns table (unreachable bigint, watching bigint, blocked bigint, rolled_at timestamptz, rolled_to timestamptz)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
begin
  perform messaging.reach_admin();
  return query
  select count(*) filter (where not r.blocked and messaging.number_state(r.msisdn, 'marketing') = 'unreachable'),
         count(*) filter (where not r.blocked and r.failure_days > 0 and messaging.number_state(r.msisdn, 'marketing') is null),
         count(*) filter (where r.blocked),
         (select s.rolled_at from messaging.reach_settings s), (select s.rolled_to from messaging.reach_settings s)
    from messaging.number_reach r;
end $$;
revoke all on function messaging.reach_counts() from public;
grant execute on function messaging.reach_counts() to proveandlaunch_app;

-- Blocks numbers (at most 50,000 a call), keeping any delivery history. Returns how many were newly blocked. The
-- caller writes the audit entry in the same transaction.
create or replace function messaging.reach_block(p_msisdns bigint[], p_note text, p_by uuid) returns int
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare n int;
begin
  perform messaging.reach_admin();
  if cardinality(p_msisdns) > 50000 then raise exception 'reach_block: at most 50,000 numbers at once'; end if;
  insert into messaging.number_reach as r (msisdn, blocked, block_note, blocked_by, blocked_at)
  select distinct x, true, left(p_note, 200), p_by, now() from unnest(p_msisdns) x
  on conflict (msisdn) do update set blocked = true, block_note = excluded.block_note, blocked_by = excluded.blocked_by,
    blocked_at = excluded.blocked_at, updated_at = now()
    where not r.blocked;
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function messaging.reach_block(bigint[], text, uuid) from public;
grant execute on function messaging.reach_block(bigint[], text, uuid) to proveandlaunch_app;

-- Unblocks one number. Its learned failures stay (it may still be unreachable). True when it was blocked.
create or replace function messaging.reach_unblock(p_msisdn bigint) returns boolean
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare n int;
begin
  perform messaging.reach_admin();
  update messaging.number_reach set blocked = false, block_note = null, blocked_by = null, blocked_at = null, updated_at = now()
   where msisdn = p_msisdn and blocked;
  get diagnostics n = row_count;
  delete from messaging.number_reach where msisdn = p_msisdn and failure_days = 0 and not blocked;
  return n = 1;
end $$;
revoke all on function messaging.reach_unblock(bigint) from public;
grant execute on function messaging.reach_unblock(bigint) to proveandlaunch_app;

-- Forgets one number's learned failures (for example the owner says it works), so it is sent to again. A blocked
-- number stays blocked. True when it had failures.
create or replace function messaging.reach_forget(p_msisdn bigint) returns boolean
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare n int;
begin
  perform messaging.reach_admin();
  update messaging.number_reach set failure_days = 0, first_failed_at = null, last_failed_at = null, updated_at = now()
   where msisdn = p_msisdn and failure_days > 0;
  get diagnostics n = row_count;
  delete from messaging.number_reach where msisdn = p_msisdn and failure_days = 0 and not blocked;
  return n = 1;
end $$;
revoke all on function messaging.reach_forget(bigint) from public;
grant execute on function messaging.reach_forget(bigint) to proveandlaunch_app;

/*
 * Skipped texts per business in [p_from, p_to): how many, their parts, what was charged for them and what was
 * waived (the business's saving). Counts and money only. At most 93 days, read through (tenant_id, accepted_at).
 */
create or replace function messaging.reach_savings(p_from timestamptz, p_to timestamptz)
returns table (tenant_id uuid, skipped bigint, parts bigint, charged_ucr bigint, waived_ucr bigint)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
begin
  perform messaging.reach_admin();
  if p_to <= p_from or p_to - p_from > interval '93 days' then raise exception 'reach_savings: up to 93 days'; end if;
  return query
  select m.tenant_id, count(*),
         coalesce(sum(m.parts), 0)::bigint, coalesce(sum(m.price_ucr), 0)::bigint, coalesce(sum(m.waived_ucr), 0)::bigint
    from messaging.messages m
   where m.accepted_at >= p_from and m.accepted_at < p_to
     and m.status = 'rejected' and m.error_code like 'skipped:%'
   group by m.tenant_id;
end $$;
revoke all on function messaging.reach_savings(timestamptz, timestamptz) from public;
grant execute on function messaging.reach_savings(timestamptz, timestamptz) to proveandlaunch_app;

-- ---------- What a business sees ----------

-- Whether the signed-in business is checked, and whether its skipped texts are charged. Nothing else about the list.
create or replace function messaging.my_reach_setting() returns table (checked boolean, charge_skipped boolean)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select b.tenant_id is not null, coalesce(b.charge_skipped, true)
    from (select 1) one left join messaging.reach_businesses b on b.tenant_id = app.current_tenant()
$$;
revoke all on function messaging.my_reach_setting() from public;
grant execute on function messaging.my_reach_setting() to proveandlaunch_app;
