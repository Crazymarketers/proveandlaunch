-- One platform SMS API, signed into by each person (owner, 21 Dec 2026: "Nobody can create API. The admin has a
-- universal API that is given to people ... with the username and password of the business owner or their team
-- members. They can be able to send SMS. Based on the rules set by the owner of the business."; decision card: a
-- separate SMS password, never the sign-in password).
--
-- Before this, a business made its own API keys and the super admin made SMPP logins for it, and every message sent
-- through them belonged to the business as a whole: nobody's allowance applied (finding S-221). Now:
--
--  * Businesses can't make API keys or SMPP logins any more, and nor can the console: the app role loses its insert
--    grants. Every existing business key and login is switched off here (the gateway isn't hosted yet, so nothing
--    live depends on them); their rows stay, because sent messages point at them.
--  * Each person gets one SMS sign-in (a row in messaging.smpp_logins with user_id): their SMS username and an SMS
--    password the owner sets or resets for them, shown once and kept only as an Argon2id hash. It works for both the
--    HTTP API (HTTP Basic) and SMPP (system_id and password). Only the owner sets, resets or switches one off, through
--    messaging.set_sms_signin / messaging.set_sms_signin_state, which write the audit entry themselves.
--  * Every message sent with a sign-in records who sent it (messages.sent_by). gw_accept checks, for that person,
--    that they are still active, still have the SMS service and that their allowance covers the batch (the owner's
--    rules); the owner sends from the business balance as before.
--
-- Undo (no data is lost; business keys and logins stay switched off unless turned back on by hand):
--   drop function messaging.set_sms_signin(uuid, text, text), messaging.set_sms_signin_state(uuid, text, text[], boolean),
--     messaging.allowance_refusal(uuid, uuid, text, bigint, boolean), identity.sms_sender_role(uuid, uuid),
--     messaging.gw_may_spend(uuid, bigint); put gw_message, gw_messages and grant_gateway back from 0085;
--   restore gw_login, gw_accept, gw_accepted, gw_balance, gw_key_used and key_tenant from 0098/0094/0085, then
--   select messaging.grant_gateway();
--   put 0091's department_scope policy on messaging.messages back; alter table messaging.messages drop column sent_by; alter table messaging.smpp_logins drop constraint smpp_logins_user_fk,
--     drop column user_id, drop column last_used_at, drop column set_by, drop column platform_locked, drop column http_any
--     (drop index identity.users_tenant_id_id if nothing else uses it), then put 0085's system_id check back;
--   put messages_check1/messages_check2 back in place of messages_door_cred (after HTTP sign-in messages are moved);
--   alter table messaging.http_idempotency add the api_key_id foreign key back (after deleting rows for sign-ins);
--   re-grant the app's insert on messaging.smpp_logins and messaging.api_keys (0085).

-- ---------- Sign-ins ----------

alter table messaging.smpp_logins
  add column user_id uuid,
  add column set_by uuid references identity.users(id),
  add column last_used_at timestamptz,
  -- The super admin's lock, kept apart from the owner's on/off switch (status), so neither undoes the other (S-341):
  -- an owner resetting a password can't lift an abuse lock, and the console can't switch on what the owner switched off.
  add column platform_locked boolean not null default false,
  -- HTTP from any address only when the owner chose it for this person (S-340); otherwise HTTP, like SMPP, accepts only
  -- the listed addresses, and an empty list means nobody. The choice is audited (set_sms_signin_state).
  add column http_any boolean not null default false;
-- The person belongs to the sign-in's business at table level too, not only in the definer (S-343).
create unique index if not exists users_tenant_id_id on identity.users(tenant_id, id);
alter table messaging.smpp_logins add constraint smpp_logins_user_fk foreign key (tenant_id, user_id) references identity.users(tenant_id, id);
create unique index smpp_logins_one_per_person on messaging.smpp_logins(user_id) where user_id is not null;
-- An SMS username is the person's own platform username where it fits SMPP's 15 characters, so the gateway accepts
-- dots, dashes and underscores too.
alter table messaging.smpp_logins drop constraint smpp_logins_system_id_check;
alter table messaging.smpp_logins add constraint smpp_logins_system_id_check check (system_id ~ '^[a-z0-9][a-z0-9._-]{3,14}$');

-- Business keys and logins made before today stop working (S-221): from now on every send belongs to a person.
-- Each one retired gets its own audit line (actor: the system), so the change is traceable per business (S-345).
with k as (update messaging.api_keys set status = 'revoked', revoked_at = coalesce(revoked_at, now()) where status = 'active'
           returning id, tenant_id, prefix)
insert into platform.audit_log(tenant_id, actor_user_id, actor_role, action, target_type, target_id, metadata)
  select tenant_id, null, 'system', 'sms.credential_retired', 'api_key', id::text,
         jsonb_build_object('prefix', prefix, 'label', 'Business API key retired: each person now signs in with their own SMS password')
  from k;
with l as (update messaging.smpp_logins set status = 'disabled' where user_id is null and status <> 'disabled'
           returning id, tenant_id, system_id)
insert into platform.audit_log(tenant_id, actor_user_id, actor_role, action, target_type, target_id, metadata)
  select tenant_id, null, 'system', 'sms.credential_retired', 'smpp_login', id::text,
         jsonb_build_object('system_id', system_id, 'label', 'Business SMPP login retired: each person now signs in with their own SMS password')
  from l;
-- And none can be made again: only a person's sign-in, through the owner's definer function below.
alter table messaging.smpp_logins add constraint smpp_logins_person check (user_id is not null or status = 'disabled');
revoke insert on messaging.api_keys from proveandlaunch_app;
revoke insert, update (password_hash, password_changed_at) on messaging.smpp_logins from proveandlaunch_app;
grant select (user_id, set_by, last_used_at, platform_locked, http_any) on messaging.smpp_logins to proveandlaunch_app;
-- The console sets and lifts its lock (platform rows only, by RLS); the owner's switch and addresses go through the
-- definers below, so the app loses direct update on them.
grant update (platform_locked) on messaging.smpp_logins to proveandlaunch_app;

-- A saved Idempotency-Key answer now belongs to a key or a sign-in (both uuids; rows last 24 hours).
alter table messaging.http_idempotency drop constraint http_idempotency_api_key_id_fkey;

-- Who sent each message through a sign-in, so their allowance and reports count it (campaign messages keep
-- campaigns.started_by). The index serves the allowance check, which sums one person's sends in a period.
alter table messaging.messages add column sent_by uuid;
-- A message sent over HTTP with a sign-in points at the sign-in (login_id), like an SMPP one; an old key's at its key.
alter table messaging.messages drop constraint messages_check1, drop constraint messages_check2;
alter table messaging.messages add constraint messages_door_cred check (
  case door when 'smpp' then login_id is not null and api_key_id is null
            when 'http' then num_nonnulls(login_id, api_key_id) = 1
            else login_id is null and api_key_id is null end);
create index messages_sent_by on messaging.messages(tenant_id, sent_by, accepted_at) include (price_ucr) where sent_by is not null;

-- A person now sends API and SMPP messages as themselves, so they see their own (in Reports and their allowance) as
-- well as their campaigns'. Before, only SMS managers saw API messages, which had no person behind them (0091).
drop policy department_scope on messaging.messages;
create policy department_scope on messaging.messages as restrictive for all
  using ((select app.is_platform()) or (select app.current_role()) in ('owner', 'system')
         or (campaign_id is null and (select app.current_role()) = 'marketing_lead')
         or (campaign_id is null and sent_by = (select app.current_user_id()))
         or (campaign_id is not null and exists (select 1 from messaging.campaigns c where c.id = campaign_id)));

-- ---------- Who may send ----------

-- The person's role if they may send texts for this business right now (active, in this business, the business
-- active, and the owner hasn't taken the SMS service away), else null. Only the messaging definers call it.
create or replace function identity.sms_sender_role(p_tenant uuid, p_user uuid) returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select u.role from identity.users u join identity.tenants t on t.id = u.tenant_id
   where u.id = p_user and u.tenant_id = p_tenant and u.status = 'active' and t.status = 'active'
     and (u.services is null or 'sms' = any(u.services))
$$;
revoke all on function identity.sms_sender_role(uuid, uuid) from public;

-- Whether a person's allowance covers p_cost more (µcr), the same sums as products/messaging/messaging/allowances.ts: spent in
-- the period (their campaigns' messages and their own sends) plus what their running campaigns still hold back.
-- Locks the allowance row, so two batches can't both use the last of it. Null when it fits, else 'allowance_used'.
create or replace function messaging.allowance_refusal(p_tenant uuid, p_user uuid, p_role text, p_cost bigint, p_lock boolean default true) returns text
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare a messaging.sms_allowances; v_from timestamptz; v_spent bigint; v_held bigint;
begin
  if p_role = 'owner' then return null; end if;   -- the owner's limit is the business balance
  -- A send locks the row; an estimate (p_lock false) only reads, so repeated estimates never hold up real sends (S-344).
  if p_lock then
    select * into a from messaging.sms_allowances where tenant_id = p_tenant and user_id = p_user for update;
  else
    select * into a from messaging.sms_allowances where tenant_id = p_tenant and user_id = p_user;
  end if;
  if a.user_id is null or a.kind = 'none' then return 'allowance_used'; end if;
  if a.kind = 'unlimited' then return null; end if;
  v_from := case when a.kind = 'monthly' then date_trunc('month', now() at time zone 'UTC') at time zone 'UTC' else a.since end;
  select coalesce(sum(m.price_ucr), 0) into v_spent from messaging.messages m
   where m.tenant_id = p_tenant and m.sent_by = p_user and m.accepted_at >= v_from;
  v_spent := v_spent + coalesce((select sum(m.price_ucr) from messaging.messages m join messaging.campaigns c on c.id = m.campaign_id
                                  where c.tenant_id = p_tenant and c.started_by = p_user and m.accepted_at >= v_from), 0);
  v_held := coalesce((select sum(c.allowance_ucr * greatest(c.recipients - c.accepted - c.refused, 0) / greatest(c.recipients, 1))
                        from messaging.campaigns c
                       where c.tenant_id = p_tenant and c.started_by = p_user and c.status in ('running', 'paused') and c.allowance_ucr is not null), 0);
  if v_spent + v_held + p_cost > a.credits_ucr then return 'allowance_used'; end if;
  return null;
end $$;
revoke all on function messaging.allowance_refusal(uuid, uuid, text, bigint, boolean) from public;

-- ---------- The owner sets, resets and switches off sign-ins ----------

-- Sets (or resets) one person's SMS password, making their sign-in the first time. Owner only, for a person of the
-- same business who may send texts. The password itself never reaches the database: the app hashes it (Argon2id) and
-- shows it to the owner once. Returns the sign-in's username. The audit entry is written here, in the same transaction.
create or replace function messaging.set_sms_signin(p_user uuid, p_username text, p_hash text) returns text
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare me uuid := app.current_tenant(); v_role text; v_name text; v_id uuid; v_new boolean;
begin
  if me is null or app.current_role() <> 'owner' or app.is_platform() then
    raise exception 'only the business owner sets SMS passwords' using errcode = '42501';
  end if;
  if p_hash is null or p_hash not like '$argon2id$%' then raise exception 'bad password hash' using errcode = '22023'; end if;
  v_role := identity.sms_sender_role(me, p_user);
  if v_role is null then raise exception 'that person can''t send texts' using errcode = '42501'; end if;
  select id, system_id into v_id, v_name from messaging.smpp_logins where user_id = p_user and tenant_id = me for update;
  v_new := v_id is null;
  if v_new then
    v_name := lower(btrim(p_username));
    insert into messaging.smpp_logins(tenant_id, user_id, system_id, password_hash, label, status, allowed_cidrs, set_by, created_by)
      values (me, p_user, v_name, p_hash, 'SMS sign-in', 'active', '{}', app.current_user_id(), app.current_user_id())
      returning id into v_id;
  else
    update messaging.smpp_logins set password_hash = p_hash, password_changed_at = now(), status = 'active', set_by = app.current_user_id()
     where id = v_id;
  end if;
  insert into platform.audit_log(tenant_id, actor_user_id, actor_role, action, target_type, target_id, metadata)
    values (me, app.current_user_id(), app.current_role(), case when v_new then 'sms.signin_created' else 'sms.password_reset' end, 'user', p_user::text,
            jsonb_build_object('field', 'SMS password', 'before', case when v_new then '—' else 'Set' end, 'after', 'Set',
                               'label', case when v_new then 'SMS sign-in made, username ' || v_name else 'SMS password reset' end));
  return v_name;
end $$;

-- Switches a person's sign-in on or off, and sets the addresses it may be used from: both doors refuse every address
-- until at least one is listed, unless the owner chose "any address" for the HTTP API (p_http_any, S-340). Owner only.
-- A super admin lock (platform_locked) is left as it is: switching on here never lifts it (S-341). Audited here, with
-- the addresses before and after.
create or replace function messaging.set_sms_signin_state(p_user uuid, p_status text, p_cidrs text[], p_http_any boolean default null) returns boolean
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare me uuid := app.current_tenant(); old messaging.smpp_logins;
begin
  if me is null or app.current_role() <> 'owner' or app.is_platform() then
    raise exception 'only the business owner changes SMS sign-ins' using errcode = '42501';
  end if;
  if p_status not in ('active', 'disabled') then raise exception 'bad status' using errcode = '22023'; end if;
  select * into old from messaging.smpp_logins where user_id = p_user and tenant_id = me for update;
  if old.id is null then return false; end if;
  if p_status = 'active' and identity.sms_sender_role(me, p_user) is null then
    raise exception 'that person can''t send texts' using errcode = '42501';
  end if;
  update messaging.smpp_logins set status = p_status, allowed_cidrs = coalesce(p_cidrs, old.allowed_cidrs),
         http_any = coalesce(p_http_any, old.http_any), set_by = app.current_user_id() where id = old.id;
  insert into platform.audit_log(tenant_id, actor_user_id, actor_role, action, target_type, target_id, metadata)
    values (me, app.current_user_id(), app.current_role(), 'sms.signin_changed', 'user', p_user::text,
            jsonb_build_object('field', 'SMS sign-in', 'before', case when old.status = 'active' then 'On' else 'Off' end,
                               'after', case when p_status = 'active' then 'On' else 'Off' end,
                               'addresses_before', to_jsonb(old.allowed_cidrs), 'addresses', to_jsonb(coalesce(p_cidrs, old.allowed_cidrs)),
                               'any_address_before', old.http_any, 'any_address', coalesce(p_http_any, old.http_any),
                               'label', case when p_status = 'active' then 'SMS sign-in on' else 'SMS sign-in switched off' end));
  return true;
end $$;

do $$ declare f text; begin
  foreach f in array array['messaging.set_sms_signin(uuid, text, text)', 'messaging.set_sms_signin_state(uuid, text, text[], boolean)'] loop
    execute format('revoke all on function %s from public', f);
    execute format('grant execute on function %s to proveandlaunch_app', f);
  end loop;
end $$;

-- ---------- The gateway ----------

-- A sign-in by its username, for both doors: SMPP binds (system_id) and the HTTP API (HTTP Basic). Only person
-- sign-ins; status is 'active' only while the sign-in is on and the person may still send. smpp_on and api_on say
-- whether the super admin left each door open for the business (business_features).
drop function messaging.gw_login(text);
create function messaging.gw_login(p_system_id text)
returns table (login_id uuid, tenant_id uuid, password_hash text, allowed_cidrs text[], tps int, max_binds int,
               classes text[], status text, can_text boolean, senders text[], user_id uuid, smpp_on boolean, api_on boolean,
               http_any boolean)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select l.id, l.tenant_id, l.password_hash, l.allowed_cidrs, l.tps, l.max_binds, l.classes,
         case when l.status = 'active' and not l.platform_locked and identity.sms_sender_role(l.tenant_id, l.user_id) is not null then 'active' else 'disabled' end,
         identity.can_text(l.tenant_id),
         coalesce((select array_agg(distinct s.sender) from messaging.sender_ids s where s.tenant_id = l.tenant_id and s.status = 'approved'), '{}'),
         l.user_id, messaging.feature_on(l.tenant_id, 'smpp'), messaging.feature_on(l.tenant_id, 'api'), l.http_any
  from messaging.smpp_logins l where l.system_id = lower(p_system_id) and l.user_id is not null
$$;

-- The business behind an HTTP caller: a live API key (none are left active) or a person's sign-in.
create or replace function messaging.key_tenant(p_key uuid) returns uuid
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(
    (select k.tenant_id from messaging.api_keys k where k.id = p_key and k.status = 'active' and k.mode = 'live'),
    (select l.tenant_id from messaging.smpp_logins l where l.id = p_key and l.user_id is not null and l.status = 'active' and not l.platform_locked))
$$;

-- The balance for an active key (test keys included, as in 0085) or an active person's sign-in.
create or replace function messaging.gw_balance(p_key uuid) returns bigint
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select billing.sms_balance_ucr(t.tenant_id) - coalesce((select c.ucr from messaging.charge_carry c where c.tenant_id = t.tenant_id), 0)
  from (select coalesce((select k.tenant_id from messaging.api_keys k where k.id = p_key and k.status = 'active'),
                        messaging.key_tenant(p_key)) tenant_id) t where t.tenant_id is not null
$$;

create or replace function messaging.gw_key_used(p_key uuid) returns void
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
begin
  update messaging.api_keys set last_used_at = now()
   where id = p_key and (last_used_at is null or last_used_at < now() - interval '1 minute');
  update messaging.smpp_logins set last_used_at = now()
   where id = p_key and (last_used_at is null or last_used_at < now() - interval '1 minute');
end $$;

-- As in 0094, plus: an HTTP message sent with a sign-in carries the sign-in in login_id.
create or replace function messaging.gw_accepted(p_door text, p_cred uuid, p_ref text) returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce((select jsonb_build_object('ok', true, 'ids', jsonb_build_array(m.id), 'prices', jsonb_build_array(m.price_ucr),
            'skipped', jsonb_build_array(case when m.error_code like 'skipped:%' then substr(m.error_code, 9) end))
     from messaging.messages m
    where m.ref = p_ref and m.door = p_door
      and ((p_door = 'smpp' and m.login_id = p_cred) or (p_door = 'http' and (m.api_key_id = p_cred or m.login_id = p_cred))
           or (p_door = 'web' and m.campaign_id = p_cred))),
    jsonb_build_object('ok', false, 'code', 'not_found'))
$$;

-- What a person may spend (for POST /v1/messages/estimate): null when a batch costing p_cost would be accepted as far
-- as the owner's rules go, else not_allowed_by_owner or allowance_used. Sign-ins only; the gateway calls it.
create or replace function messaging.gw_may_spend(p_login uuid, p_cost bigint) returns text
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare l messaging.smpp_logins; v_role text;
begin
  select * into l from messaging.smpp_logins where id = p_login and user_id is not null;
  if l.id is null or l.status <> 'active' or l.platform_locked then return 'not_allowed_by_owner'; end if;
  v_role := identity.sms_sender_role(l.tenant_id, l.user_id);
  if v_role is null then return 'not_allowed_by_owner'; end if;
  return messaging.allowance_refusal(l.tenant_id, l.user_id, v_role, greatest(p_cost, 0), false);
end $$;

-- A sign-in reads only the messages it sent itself (a team member never sees a colleague's numbers through the API);
-- an old business key still reads the business's API messages as before.
create or replace function messaging.gw_message(p_key uuid, p_ref text)
returns table (ref text, status text, class text, sender text, msisdn bigint, parts smallint, price_ucr bigint, error_code text,
               customer_ref text, accepted_at timestamptz, release_at timestamptz, submitted_at timestamptz, done_at timestamptz)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select m.ref, m.status, m.class, m.sender, m.msisdn, m.parts, m.price_ucr, m.error_code, m.customer_ref, m.accepted_at,
         m.release_at, m.submitted_at, m.done_at
  from messaging.messages m where m.ref = p_ref and m.tenant_id = messaging.key_tenant(p_key)
    and (m.login_id = p_key or not exists (select 1 from messaging.smpp_logins l where l.id = p_key))
$$;

create or replace function messaging.gw_messages(p_key uuid, p_since timestamptz, p_status text, p_after text, p_limit int)
returns table (ref text, status text, class text, sender text, msisdn bigint, parts smallint, price_ucr bigint, error_code text,
               customer_ref text, accepted_at timestamptz, release_at timestamptz, submitted_at timestamptz, done_at timestamptz)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  with t as (select messaging.key_tenant(p_key) tenant, exists (select 1 from messaging.smpp_logins l where l.id = p_key) signin),
  cur as (select m.accepted_at, m.id from messaging.messages m, t where m.ref = p_after and m.tenant_id = t.tenant)
  select m.ref, m.status, m.class, m.sender, m.msisdn, m.parts, m.price_ucr, m.error_code, m.customer_ref, m.accepted_at,
         m.release_at, m.submitted_at, m.done_at
  from messaging.messages m, t
  where m.tenant_id = t.tenant
    and (not t.signin or m.login_id = p_key)
    and m.accepted_at >= greatest(coalesce(p_since, now() - interval '90 days'), now() - interval '90 days')
    and (p_status is null or m.status = p_status)
    and (p_after is null or (m.accepted_at, m.id) < (select cur.accepted_at, cur.id from cur))
  order by m.accepted_at desc, m.id desc
  limit least(greatest(coalesce(p_limit, 50), 1), 100)
$$;

-- Saves an accepted batch and charges it (as 0098), plus for a person's sign-in: they must still be allowed to send
-- (not_allowed_by_owner), their allowance must cover the batch (allowance_used), and each message records them.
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


-- The gateway's grants, with the new function added (gw_login was dropped and made again above).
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
    'messaging.gw_may_spend(uuid, bigint)'] loop
    execute format('grant execute on function %s to proveandlaunch_smsgw', f);
  end loop;
  return true;
end $$;

revoke all on function messaging.gw_login(text), messaging.gw_may_spend(uuid, bigint) from public;
select messaging.grant_gateway();
