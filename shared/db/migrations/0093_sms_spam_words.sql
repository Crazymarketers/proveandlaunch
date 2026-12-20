-- Spam words: the super admin's word list that charges a message but never sends it (asked 2026-12-20).
--
-- The person's rule: "give super admin the right to input spam words. If these users should send that SMS, we will
-- take their credit but never submit to the provider." Businesses get no word list of their own.
--
-- What changes:
--  * messaging.content_rules gains a fourth action, 'spam', next to block (refused before acceptance, never charged),
--    hold (kept for the super admin's review) and warn. A gateway that doesn't know 'spam' yet treats it as block
--    (sms/gateway Main.kt ruleLevel), so an older gateway never sends a spam text.
--  * messaging.gw_accept takes a 'spam' flag per item. The message is saved and charged as usual, then finished at
--    once as 'failed' with code 1026 ("matched a blocked word"), so gw_claim, the restart scan and the re-send all
--    skip it: none of them picks up a finished message. Retries already refuse code 1026 (NO_RETRY_CODES), and the
--    route failure alerts leave it out, since the business caused it, not the route.
--
-- Undo: alter table messaging.content_rules drop constraint content_rules_action_check, add constraint
--   content_rules_action_check check (action in ('block','hold','warn')) (after deleting or changing every 'spam'
--   rule); then run messaging.gw_accept's definition from 0085_messaging.sql again. Messages already finished as spam
--   stay as they are: they were charged and never sent, and that record must not change. Also: drop function
--   messaging.platform_spam_stopped(); drop index messaging.messages_spam_stopped; drop index
--   messaging.content_rules_one_per_word.

alter table messaging.content_rules drop constraint if exists content_rules_action_check;
alter table messaging.content_rules add constraint content_rules_action_check check (action in ('block','hold','warn','spam'));

-- One rule per word and place: two rules for the same word with different actions would leave the super admin
-- guessing which one applies (the strictest does).
-- Two rules that differ only in letter case would stop the index; say which ones, so they can be merged by hand.
do $$
declare d text;
begin
  select string_agg(w, ', ') into d from (
    select lower(pattern) w from messaging.content_rules
     group by lower(pattern), applies_to, coalesce(country, ''), coalesce(network, '') having count(*) > 1) x;
  if d is not null then
    raise exception 'content_rules has the same word more than once (%); keep one of each, then run this migration again', d;
  end if;
end $$;
create unique index if not exists content_rules_one_per_word
  on messaging.content_rules (lower(pattern), applies_to, coalesce(country, ''), coalesce(network, ''));

-- gw_accept as in 0085_messaging.sql, plus the spam flag (marked below). Grants carry over: create or replace keeps them.
create or replace function messaging.gw_accept(p_door text, p_cred uuid, p_items jsonb) returns jsonb
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_tenant uuid; v_classes text[]; v_status text; v_test boolean := false; v_why text;
  v_n int; v_total bigint := 0; v_parts int := 0; v_prices bigint[] := '{}'; v_price bigint;
  v_carry bigint; v_avail bigint; v_new bigint; v_ids bigint[]; v_spam bigint[];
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

  -- Spam words (migration 0093, the super admin's word list): the message is saved and charged like any other, then
  -- finished at once as undelivered with the blocked-word code, so nothing can ever claim and send it. Finishing it
  -- here, in the same transaction as the charge, means a gateway restart can't send it either. The status change also
  -- queues the HTTP API's webhook report, so every door hears the same final answer.
  select array_agg(v_ids[e.ord]) into v_spam
    from jsonb_array_elements(p_items) with ordinality e(value, ord)
   where coalesce((e.value->>'spam')::boolean, false);
  if v_spam is not null then
    update messaging.messages set status = 'failed', error_code = '1026', done_at = now()
     where id = any(v_spam) and tenant_id = v_tenant;
  end if;

  return jsonb_build_object('ok', true, 'ids', to_jsonb(v_ids), 'prices', to_jsonb(v_prices), 'stopped', coalesce(to_jsonb(v_spam), '[]'::jsonb));
exception
  when invalid_text_representation or numeric_value_out_of_range or check_violation or not_null_violation
       or invalid_datetime_format or datetime_field_overflow then
    return jsonb_build_object('ok', false, 'code', 'bad_item');
  when unique_violation then
    -- A ref already saved: refuse rather than save twice. When the gateway retries a save whose answer it lost, it
    -- asks gw_accepted for the first result instead of charging again (finding S-031).
    return jsonb_build_object('ok', false, 'code', 'duplicate');
end $$;

-- How many messages the spam words stopped, for the super admin's word list screen: counts only, no text, number or
-- business, so the support gate around business messages stays shut. The partial index keeps it cheap however many
-- messages there are.
create index if not exists messages_spam_stopped on messaging.messages(accepted_at)
  where status = 'failed' and error_code = '1026';
create or replace function messaging.platform_spam_stopped()
returns table(last_day bigint, last_30_days bigint, businesses_30_days bigint)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select count(*) filter (where accepted_at > now() - interval '1 day'), count(*), count(distinct tenant_id)
    from messaging.messages
   where status = 'failed' and error_code = '1026' and accepted_at > now() - interval '30 days' and app.is_platform()
$$;
revoke all on function messaging.platform_spam_stopped() from public;
grant execute on function messaging.platform_spam_stopped() to proveandlaunch_app;
