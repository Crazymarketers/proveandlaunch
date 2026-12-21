-- Countries each business may send to, and alerts on sudden traffic to one number range (SMS pumping;
-- docs/industry/sms/RULES.md, IND-024: "A new login or key sends to its home country only ... Alert on
-- destination-prefix spikes ... Keep a kill switch per country and per business"). Owner, 21 Dec 2026: "You have
-- permission to update anything ... keep running until everything is built."
--
--  * messaging.traffic_guard (one row, super admin): open_to_all, the countries every business may send to (Nigeria
--    to start, where the platform sells), and the spike rule (spike_min texts to one 6-digit number range in an hour,
--    at least spike_ratio times that range's usual hour for the business over the day before).
--  * messaging.business_countries: more countries the super admin opened for one business, with a reason. A business
--    can read its own list (to say why a country is refused); only the super admin changes it.
--  * gw_accept refuses a text to any other country with code country_closed, before pricing and charging, on every
--    door (SMPP, HTTP, campaigns). Countries already used in the last year are opened for each business here, so
--    nobody's working traffic stops when this is applied.
--  * messaging.traffic_spikes(): the hourly check (scheduled job, system context) lists the ranges over the rule, and
--    the app raises one high alert per business, range and day. The kill switches already exist: block a country
--    (0108) or switch a business's sending off (Features, 0098).
--
-- Undo: put messaging.gw_accept() back from 0106; drop function messaging.traffic_spikes(), messaging.country_open(uuid, text);
--   drop table messaging.business_countries, messaging.traffic_guard.

create table messaging.traffic_guard (
  id boolean primary key default true check (id),
  -- Two-letter codes, at least one (with none, nobody could send), no gaps.
  open_to_all text[] not null default '{NG}' check (array_to_string(open_to_all, ',') ~ '^[A-Z]{2}(,[A-Z]{2})*$'
    and array_position(open_to_all, null) is null and cardinality(open_to_all) <= 250),
  spike_min int not null default 200 check (spike_min between 20 and 1000000),
  spike_ratio int not null default 10 check (spike_ratio between 2 and 1000),
  checked_at timestamptz,
  updated_by uuid,
  updated_at timestamptz not null default now()
);
insert into messaging.traffic_guard default values;
alter table messaging.traffic_guard enable row level security;
alter table messaging.traffic_guard force row level security;
create policy platform_only on messaging.traffic_guard using ((select app.is_platform())) with check ((select app.is_platform()));
grant select, update (open_to_all, spike_min, spike_ratio, updated_by, updated_at) on messaging.traffic_guard to proveandlaunch_app;

create table messaging.business_countries (
  tenant_id uuid not null references identity.tenants(id),
  country text not null check (country ~ '^[A-Z]{2}$'),
  reason text not null check (char_length(reason) between 3 and 300),
  opened_by uuid,
  opened_at timestamptz not null default now(),
  primary key (tenant_id, country)
);
alter table messaging.business_countries enable row level security;
alter table messaging.business_countries force row level security;
create policy read_own on messaging.business_countries for select
  using ((select app.is_platform()) or tenant_id = (select app.current_tenant()));
create policy platform_write on messaging.business_countries for all
  using ((select app.is_platform())) with check ((select app.is_platform()));
grant select, insert (tenant_id, country, reason, opened_by), delete on messaging.business_countries to proveandlaunch_app;

-- Whether a business may send to a country: open to every business, or opened for this one.
create or replace function messaging.country_open(p_tenant uuid, p_country text) returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select p_country = any((select g.open_to_all from messaging.traffic_guard g)::text[])
      or exists (select 1 from messaging.business_countries b where b.tenant_id = p_tenant and b.country = p_country)
$$;
revoke all on function messaging.country_open(uuid, text) from public;

-- Nobody's working traffic stops: every country a business sent to in the last year (texts older than 90 days are in
-- the monthly archive, so in practice the last 90 days) stays open for it. Messages have forced row-level security,
-- so a role that can't bypass it would read none and silently close every country but Nigeria (S-367): stop instead.
do $$ begin
  if not exists (select 1 from pg_roles where rolname = current_user and (rolbypassrls or rolsuper)) then
    raise exception '0114: apply as proveandlaunch_owner (it must read every business''s messages to keep their countries open)';
  end if;
end $$;
insert into messaging.business_countries(tenant_id, country, reason)
select distinct m.tenant_id, m.country, 'Already sending there when country access started (0114)'
  from messaging.messages m
 where m.accepted_at > now() - interval '365 days'
   and not (m.country = any((select g.open_to_all from messaging.traffic_guard g)::text[]))
on conflict do nothing;

-- gw_accept as in 0106, with the country check (marked 0114).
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
  -- 0106: the person behind a sign-in, their role, and whether the HTTP caller is a sign-in rather than an old key.
  v_user uuid; v_role text; v_signin boolean := false;
begin
  if p_door = 'smpp' then
    select l.tenant_id, l.classes, case when l.platform_locked then 'locked' else l.status end, l.user_id into v_tenant, v_classes, v_status, v_user
      from messaging.smpp_logins l where l.id = p_cred and l.user_id is not null;
  elsif p_door = 'http' then
    -- 0106: a person's sign-in (HTTP Basic). The old business API keys below are all revoked; the branch stays only
    -- so a key switched back on by hand still answers the way it always did.
    select l.tenant_id, l.classes, case when l.platform_locked then 'locked' else l.status end, l.user_id into v_tenant, v_classes, v_status, v_user
      from messaging.smpp_logins l where l.id = p_cred and l.user_id is not null;
    v_signin := v_tenant is not null;
    if not v_signin then
      select k.tenant_id, k.classes, case when k.status = 'active' then 'active' else 'off' end, k.mode = 'test'
        into v_tenant, v_classes, v_status, v_test from messaging.api_keys k where k.id = p_cred;
    end if;
  elsif p_door = 'web' then
    -- A campaign's numbers: only its own class, and only while it runs (a pause or stop takes effect at once).
    select c.tenant_id, array[c.class], case when c.status = 'running' then 'active' else 'off' end
      into v_tenant, v_classes, v_status from messaging.campaigns c where c.id = p_cred;
  end if;
  if v_tenant is null or v_status <> 'active' then return jsonb_build_object('ok', false, 'code', 'no_login'); end if;
  -- 0098: the super admin switched this door off for the business (HTTP API, SMPP, or sending from the site, which
  -- also stops campaigns already running, finding S-275).
  if not messaging.feature_on(v_tenant, case p_door when 'smpp' then 'smpp' when 'http' then 'api' else 'web' end) then
    return jsonb_build_object('ok', false, 'code', 'not_allowed');
  end if;
  if not identity.can_text(v_tenant) then return jsonb_build_object('ok', false, 'code', 'not_allowed'); end if;
  -- 0106: the person must still be allowed to send for this business right now (active, still has the SMS service).
  -- Checked on every batch, not only at sign-in, so the owner's change takes effect at once on open connections.
  if v_user is not null then
    v_role := identity.sms_sender_role(v_tenant, v_user);
    if v_role is null then return jsonb_build_object('ok', false, 'code', 'not_allowed_by_owner'); end if;
  end if;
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
    -- 0114: a country this business may send to (the platform's open countries, or one the super admin opened for
    -- it). Checked before the sender and the price, so a new sign-in can't run up a bill abroad (SMS pumping).
    if not messaging.country_open(v_tenant, it->>'country') then
      return jsonb_build_object('ok', false, 'code', 'country_closed', 'index', i);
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

  -- 0106: the person's allowance from the owner must cover the whole batch (S-221). Checked before the business's
  -- charge lock, and it locks the person's allowance row itself, so two batches can't both use its last credits.
  if v_user is not null and v_total > 0 then
    v_why := messaging.allowance_refusal(v_tenant, v_user, v_role, v_total);
    if v_why is not null then return jsonb_build_object('ok', false, 'code', v_why); end if;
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
                                   parts, encoding, status, wants_receipt, price_ucr, waived_ucr, release_at, expires_at, sent_by)
    select v_tenant, v->>'ref', p_door, case when p_door = 'smpp' or v_signin then p_cred end, case when p_door = 'http' and not v_signin then p_cred end,
           case when p_door = 'web' then p_cred end,
           nullif(v->>'customer_ref', ''), case when p_door = 'http' then nullif(v->>'report_url', '') end, v->>'sender', (v->>'msisdn')::bigint, v->>'country', v->>'network', v->>'class',
           (v->>'parts')::smallint, v->>'encoding',
           -- Held by a content rule (finding S-033): saved as held, so a restart can never send it unreviewed.
           -- A skipped number is saved as queued here and settled just below, in this same transaction.
           case when v_skips[ord] is not null then 'queued'
                when coalesce((v->>'held')::boolean, false) then 'held'
                when coalesce((v->>'release_at')::timestamptz, now()) > now() then 'scheduled' else 'queued' end,
           coalesce((v->>'receipt')::boolean, true),
           v_prices[ord], v_waived[ord], coalesce((v->>'release_at')::timestamptz, now()), (v->>'expires_at')::timestamptz, v_user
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

revoke all on function messaging.gw_accept(text, uuid, jsonb) from public;
select messaging.grant_gateway();

/*
 * Number ranges (country and the first 6 digits) a business sent at least spike_min texts to in the last hour, and at
 * least spike_ratio times its usual hour to that range over the 24 hours before (a range it never used counts as 1 an
 * hour). One grouped pass over the busy businesses' last day, not one scan per range (S-366); a day keeps the read
 * small for the biggest senders while still catching a range that jumps. Scheduled job only (system context), at most
 * once every 55 minutes (checked_at), at most 20 rows. Counts and the first 6 digits only; never a full number.
 */
create or replace function messaging.traffic_spikes()
returns table (tenant_id uuid, country text, prefix text, last_hour int, usual_hour numeric)
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare g messaging.traffic_guard;
begin
  if not (app.is_platform() and app.current_user_id() = '00000000-0000-0000-0000-000000000000'::uuid) then
    raise exception 'only the scheduled job checks traffic spikes' using errcode = '42501';
  end if;
  update messaging.traffic_guard t set checked_at = now()
   where t.id and (t.checked_at is null or t.checked_at < now() - interval '55 minutes') returning * into g;
  if g.id is null then return; end if;
  return query
    with hot as (
      select m.tenant_id, m.country, left(m.msisdn::text, 6) as prefix, count(*)::int as n
        from messaging.messages m
       where m.accepted_at > now() - interval '1 hour'
       group by 1, 2, 3
      having count(*) >= g.spike_min
       order by 4 desc limit 200
    ), base as (
      select m.tenant_id, m.country, left(m.msisdn::text, 6) as prefix, count(*)::numeric / 24 as usual
        from messaging.messages m
       where m.tenant_id in (select distinct h.tenant_id from hot h)
         and m.accepted_at > now() - interval '25 hours' and m.accepted_at <= now() - interval '1 hour'
       group by 1, 2, 3
    )
    select h.tenant_id, h.country, h.prefix, h.n, round(coalesce(b.usual, 0), 1)
      from hot h
      left join base b on b.tenant_id = h.tenant_id and b.country = h.country and b.prefix = h.prefix
     where h.n >= g.spike_ratio * greatest(coalesce(b.usual, 0), 1)
     order by h.n desc limit 20;
end $$;
revoke all on function messaging.traffic_spikes() from public;
grant execute on function messaging.traffic_spikes() to proveandlaunch_app;
