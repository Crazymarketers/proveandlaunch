-- USSD menus (BetaSMS spec phase 5d; owner, 21 Dec 2026: "build everything in the document"): "carrier billing, USSD".
-- A business writes a menu (screens with numbered choices and typed answers, products/messaging/messaging/ussd-menu.ts); the
-- super admin gives it a USSD code (like *347*12#) from the codes we hold with the networks; people dial it, move
-- through the screens, and their typed answers are kept for the business. The network's USSD partner calls our
-- route (/api/ussd/<partner>) for every step and we answer with the next screen (platform/integrations/ussd.ts).
--
--  * messaging.ussd_menus: a business's menus (owner and marketing lead). Only a menu with a code goes live.
--  * messaging.ussd_codes: the codes we hold and which business and menu each is given to (platform only; a business
--    reads its own through messaging.my_ussd_codes()).
--  * messaging.ussd_sessions and messaging.ussd_answers: each dial and what was typed. The business pays per session
--    (the super admin's price, fixed when the session starts), charged as the session starts, under the spend lock and
--    only while the balance covers it (S-325). Prices can be parts of a credit, so the part below a whole credit is
--    carried to the next session (messaging.ussd_carry, S-326), like the gateway's charge_carry. Kept 90 days.
--  * messaging.ussd_settings: the price per session (one row, platform only).
--
-- Undo (copy answers first if they matter): drop function messaging.ussd_open(text, text, text, bigint),
--   messaging.ussd_record(bigint, text, jsonb), messaging.purge_ussd_sessions(), messaging.my_ussd_codes(),
--   messaging.my_ussd_price(), messaging.ussd_code_requests(), messaging.ussd_traffic(), messaging.guard_ussd_menu() cascade;
--   drop table messaging.ussd_carry, messaging.ussd_answers, messaging.ussd_sessions, messaging.ussd_codes, messaging.ussd_menus, messaging.ussd_settings;
--   restore messaging.business_features_off_check without 'ussd' (0103's list).

create table messaging.ussd_settings (
  id int primary key default 1 check (id = 1),
  price_ucr_per_session bigint check (price_ucr_per_session > 0),
  updated_by uuid references identity.users(id),
  updated_at timestamptz not null default now()
);
insert into messaging.ussd_settings(id) values (1);

create table messaging.ussd_menus (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  name text not null check (char_length(name) between 1 and 80),
  -- The menu as the business wrote it; parsed and checked by products/messaging/messaging/ussd-menu.ts on save and on every dial.
  source text not null check (char_length(source) between 1 and 10000),
  status text not null default 'draft' check (status in ('draft', 'live', 'off')),
  code_requested boolean not null default false,
  created_by uuid not null references identity.users(id),
  updated_by uuid not null references identity.users(id),
  updated_at timestamptz not null default now(),
  published_at timestamptz,
  created_at timestamptz not null default now(),
  unique (id, tenant_id)
);
create index on messaging.ussd_menus(tenant_id, created_at desc);
create index on messaging.ussd_menus(created_by);
create index on messaging.ussd_menus(updated_by);
create index ussd_menus_requested on messaging.ussd_menus(code_requested) where code_requested;

create table messaging.ussd_codes (
  -- As dialled: * then digits and *, ending in #.
  code text primary key check (code ~ '^\*[0-9][0-9*]{1,20}#$'),
  tenant_id uuid references identity.tenants(id),
  menu_id uuid,
  note text check (char_length(note) <= 300),
  assigned_by uuid references identity.users(id),
  assigned_at timestamptz,
  created_at timestamptz not null default now(),
  -- A code given to a menu is given to that menu's business.
  check (menu_id is null or tenant_id is not null),
  foreign key (menu_id, tenant_id) references messaging.ussd_menus(id, tenant_id)
);
create index on messaging.ussd_codes(tenant_id);
create unique index ussd_codes_menu on messaging.ussd_codes(menu_id) where menu_id is not null;

create table messaging.ussd_sessions (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references identity.tenants(id),
  menu_id uuid not null,
  code text not null,
  -- The partner's key and its session id: one session per dial, whatever order the partner's requests arrive in.
  provider text not null check (char_length(provider) <= 60),
  provider_session text not null check (char_length(provider_session) <= 120),
  msisdn bigint not null,
  steps int not null default 0,
  last_screen text,
  price_ucr bigint not null,
  started_at timestamptz not null default now(),
  last_at timestamptz not null default now(),
  unique (provider, provider_session, code),
  foreign key (menu_id, tenant_id) references messaging.ussd_menus(id, tenant_id)
);
create index on messaging.ussd_sessions(tenant_id, started_at desc);
create index on messaging.ussd_sessions(menu_id, started_at desc);
create index ussd_sessions_age on messaging.ussd_sessions(started_at);
create index ussd_sessions_caller on messaging.ussd_sessions(tenant_id, msisdn, started_at);

create table messaging.ussd_answers (
  id bigint generated always as identity primary key,
  session_id bigint not null references messaging.ussd_sessions(id) on delete cascade,
  tenant_id uuid not null references identity.tenants(id),
  screen text not null check (char_length(screen) <= 30),
  answer text not null check (char_length(answer) <= 160),
  at timestamptz not null default now(),
  unique (session_id, screen)
);
create index on messaging.ussd_answers(tenant_id, at desc);

-- What a business owes for sessions below a whole credit (µcr, always under 1,000,000), carried to its next session.
create table messaging.ussd_carry (
  tenant_id uuid primary key references identity.tenants(id),
  ucr bigint not null default 0 check (ucr >= 0 and ucr < 1000000),
  sessions int not null default 0 check (sessions >= 0)
);

-- A business may run USSD menus (`ussd`): one more super admin switch.
alter table messaging.business_features drop constraint business_features_off_check,
  add constraint business_features_off_check check (off <@ array['api','smpp','web','address_book','repeats','scheduling','webhooks','exports','top_up','voice','email','bills','ussd']::text[]
    and array_position(off, null) is null);

do $$
declare t text;
begin
  foreach t in array array['ussd_menus', 'ussd_sessions', 'ussd_answers'] loop
    execute format('alter table messaging.%I enable row level security', t);
    execute format('alter table messaging.%I force row level security', t);
    execute format($p$create policy tenant_isolation on messaging.%I
      using ((select app.is_platform()) or tenant_id = (select app.current_tenant()))
      with check ((select app.is_platform()) or tenant_id = (select app.current_tenant()))$p$, t);
    -- Menus, who dialled and what they typed are business content: staff only inside a support session, never write.
    execute format($p$create policy support_gate on messaging.%I as restrictive for all to public
      using (not (select app.is_staff()) or app.support_open(tenant_id)) with check (not (select app.is_staff()))$p$, t);
    -- The owner and marketing lead (sms.manage) run USSD; the job and the dial route work as the system.
    execute format($p$create policy who_sees on messaging.%I as restrictive for all
      using ((select app.is_platform()) or (select app.current_role()) in ('owner', 'marketing_lead', 'system'))
      with check ((select app.is_platform()) or (select app.current_role()) in ('owner', 'marketing_lead', 'system'))$p$, t);
  end loop;
  foreach t in array array['ussd_settings', 'ussd_codes', 'ussd_carry'] loop
    execute format('alter table messaging.%I enable row level security', t);
    execute format('alter table messaging.%I force row level security', t);
    execute format('create policy platform_only on messaging.%I using ((select app.is_platform())) with check ((select app.is_platform()))', t);
  end loop;
end $$;

grant select, update (price_ucr_per_session, updated_by, updated_at) on messaging.ussd_settings to proveandlaunch_app;
-- Read-only for the console (platform rows only); only ussd_open changes it.
grant select on messaging.ussd_carry to proveandlaunch_app;
grant select, insert (code, note), update (tenant_id, menu_id, note, assigned_by, assigned_at), delete on messaging.ussd_codes to proveandlaunch_app;
grant select, insert (tenant_id, name, source, created_by, updated_by),
  update (name, source, status, code_requested, updated_by, updated_at, published_at) on messaging.ussd_menus to proveandlaunch_app;
-- Sessions and answers are written only by the definers below (the dial route and the job). No provider session id
-- for the business: it is the partner's.
grant select (id, tenant_id, menu_id, code, msisdn, steps, last_screen, price_ucr, started_at, last_at) on messaging.ussd_sessions to proveandlaunch_app;
grant select on messaging.ussd_answers to proveandlaunch_app;

-- A menu goes live only with a code given to it (a live menu nobody can dial would look like a fault). A definer:
-- the codes table is platform-only, so the business's own transaction can't see its code.
create or replace function messaging.guard_ussd_menu() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if new.status = 'live' and old.status is distinct from 'live'
     and not exists (select 1 from messaging.ussd_codes c where c.menu_id = new.id) then
    raise exception 'a menu needs a code before it goes live' using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger guard_ussd_menu before update on messaging.ussd_menus for each row execute function messaging.guard_ussd_menu();
revoke all on function messaging.guard_ussd_menu() from public;

-- The business's own codes and the price per session (both tables are platform-only).
create or replace function messaging.my_ussd_codes() returns table (code text, menu_id uuid)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select c.code, c.menu_id from messaging.ussd_codes c where c.tenant_id = app.current_tenant() order by c.code
$$;
create or replace function messaging.my_ussd_price() returns bigint
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select price_ucr_per_session from messaging.ussd_settings where id = 1 and (app.current_tenant() is not null or app.is_platform())
$$;
revoke all on function messaging.my_ussd_codes(), messaging.my_ussd_price() from public;
grant execute on function messaging.my_ussd_codes(), messaging.my_ussd_price() to proveandlaunch_app;

-- One step of a dial (the dial route, as the system user, nobody signed in). Finds the menu the code is given to and
-- the session for this partner's session id, starting one when it is new. A new session needs a live menu, a
-- business that may text and run USSD, a price, a balance that covers it with the carried part, and fewer than 30
-- sessions from this caller to this business in the last hour (a caller dialling over and over can't run up the
-- business's bill). It is charged at once: whole credits go on the ledger, the rest is carried (S-325, S-326). A
-- later step continues the session only for the same caller, menu and business, within 5 minutes of the last step,
-- so a code given to another business or a partner reusing its session ids never carries a dial across (S-324).
-- Returns the session and the menu, or nothing with the reason.
create or replace function messaging.ussd_open(p_provider text, p_session text, p_code text, p_msisdn bigint)
returns table (session_id bigint, tenant_id uuid, menu_id uuid, source text, refused text)
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare c messaging.ussd_codes; m messaging.ussd_menus; s messaging.ussd_sessions; v_price bigint; v_balance bigint; v_carry messaging.ussd_carry; v_recent int; v_credits int;
begin
  if not (app.is_platform() and app.current_user_id() = '00000000-0000-0000-0000-000000000000'::uuid) then
    raise exception 'only the dial route opens USSD sessions' using errcode = 'insufficient_privilege';
  end if;
  select * into c from messaging.ussd_codes x where x.code = p_code;
  if c.menu_id is null then return query select null::bigint, null::uuid, null::uuid, null::text, 'no menu'; return; end if;
  select * into m from messaging.ussd_menus x where x.id = c.menu_id;
  if m.status <> 'live' or not identity.can_text(m.tenant_id) or not messaging.feature_on(m.tenant_id, 'ussd') then
    return query select null::bigint, null::uuid, null::uuid, null::text, 'off'; return;
  end if;
  select * into s from messaging.ussd_sessions x where x.provider = p_provider and x.provider_session = p_session and x.code = p_code;
  if s.id is not null then
    -- The same partner session can't move to another caller, menu or business, or come back after it ended.
    if s.msisdn <> p_msisdn or s.menu_id <> m.id or s.tenant_id <> m.tenant_id or s.last_at < now() - interval '5 minutes' then return query select null::bigint, null::uuid, null::uuid, null::text, 'mismatch'; return; end if;
    return query select s.id, s.tenant_id, s.menu_id, m.source, null::text; return;
  end if;
  select price_ucr_per_session into v_price from messaging.ussd_settings where id = 1;
  if v_price is null then return query select null::bigint, null::uuid, null::uuid, null::text, 'no price'; return; end if;
  -- billing.sms_balance_ucr takes the business's spend lock first, so two first steps can't both take the last credits.
  v_balance := billing.sms_balance_ucr(m.tenant_id);
  select count(*) into v_recent from messaging.ussd_sessions x where x.tenant_id = m.tenant_id and x.msisdn = p_msisdn and x.started_at > now() - interval '1 hour';
  if v_recent >= 30 then return query select null::bigint, null::uuid, null::uuid, null::text, 'too many'; return; end if;
  insert into messaging.ussd_carry as x (tenant_id) values (m.tenant_id) on conflict on constraint ussd_carry_pkey do nothing;
  select * into v_carry from messaging.ussd_carry x where x.tenant_id = m.tenant_id for update;
  if v_balance - v_carry.ucr < v_price then return query select null::bigint, null::uuid, null::uuid, null::text, 'no credits'; return; end if;
  insert into messaging.ussd_sessions(tenant_id, menu_id, code, provider, provider_session, msisdn, price_ucr)
  values (m.tenant_id, m.id, p_code, p_provider, p_session, p_msisdn, v_price)
  on conflict (provider, provider_session, code) do nothing
  returning * into s;
  -- Two first requests at once: the other one made it (and paid); this step is refused rather than guessed at.
  if s.id is null then return query select null::bigint, null::uuid, null::uuid, null::text, 'mismatch'; return; end if;
  -- Whole credits now; the part below one credit waits for the next session.
  v_credits := ((v_carry.ucr + v_price) / 1000000)::int;
  update messaging.ussd_carry x set ucr = (v_carry.ucr + v_price) - v_credits::bigint * 1000000,
    sessions = case when v_credits > 0 then 0 else v_carry.sessions + 1 end where x.tenant_id = m.tenant_id;
  if v_credits > 0 then
    insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id, op, units)
    values (m.tenant_id, -v_credits, format('USSD, %s session%s', v_carry.sessions + 1, case when v_carry.sessions = 0 then '' else 's' end), 'usage', null, 'sms_ussd', v_carry.sessions + 1);
  end if;
  return query select s.id, s.tenant_id, s.menu_id, m.source, null::text;
end $$;

-- Records where a step ended and the answers typed on the way (the latest answer per screen wins).
create or replace function messaging.ussd_record(p_session bigint, p_screen text, p_answers jsonb) returns void
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare s messaging.ussd_sessions; a jsonb;
begin
  if not (app.is_platform() and app.current_user_id() = '00000000-0000-0000-0000-000000000000'::uuid) then
    raise exception 'only the dial route records USSD sessions' using errcode = 'insufficient_privilege';
  end if;
  update messaging.ussd_sessions set steps = steps + 1, last_screen = left(p_screen, 30), last_at = now() where id = p_session returning * into s;
  if s.id is null then return; end if;
  for a in select * from jsonb_array_elements(coalesce(p_answers, '[]'::jsonb)) limit 20 loop
    insert into messaging.ussd_answers(session_id, tenant_id, screen, answer)
    values (s.id, s.tenant_id, left(a->>'screen', 30), left(a->>'answer', 160))
    on conflict (session_id, screen) do update set answer = excluded.answer, at = now();
  end loop;
end $$;

-- Removes dials and what was typed after 90 days, for every business (the scheduled job only; S-329). Sessions are
-- paid for when they start, so nothing is waiting to be charged. Returns the sessions removed.
create or replace function messaging.purge_ussd_sessions() returns int
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare v_n int;
begin
  if not (app.is_platform() and app.current_user_id() = '00000000-0000-0000-0000-000000000000'::uuid) then
    raise exception 'only the scheduled job removes USSD sessions' using errcode = 'insufficient_privilege';
  end if;
  with d as (delete from messaging.ussd_sessions x where x.id in (select id from messaging.ussd_sessions where started_at < now() - interval '90 days' limit 50000) returning 1)
  select count(*) into v_n from d;
  return v_n;
end $$;

-- Menus waiting for a code, for the console: the business and the menu's name only.
create or replace function messaging.ussd_code_requests() returns table (menu_id uuid, tenant_id uuid, name text, requested_at timestamptz)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select m.id, m.tenant_id, m.name, m.updated_at from messaging.ussd_menus m
   where app.is_platform() and m.code_requested and not exists (select 1 from messaging.ussd_codes c where c.menu_id = m.id)
   order by m.updated_at limit 200
$$;

-- USSD per business for the console: the last 30 days' sessions and credits. Counts only, never numbers or answers.
create or replace function messaging.ussd_traffic() returns table (tenant_id uuid, sessions bigint, callers bigint, credits numeric)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select s.tenant_id, count(*), count(distinct s.msisdn), ceil(sum(s.price_ucr) / 1000000.0)
    from messaging.ussd_sessions s where app.is_platform() and s.started_at > now() - interval '30 days'
   group by s.tenant_id order by 2 desc limit 200
$$;

revoke all on function messaging.ussd_open(text, text, text, bigint), messaging.ussd_record(bigint, text, jsonb), messaging.purge_ussd_sessions(),
  messaging.ussd_code_requests(), messaging.ussd_traffic() from public;
grant execute on function messaging.ussd_open(text, text, text, bigint), messaging.ussd_record(bigint, text, jsonb), messaging.purge_ussd_sessions(),
  messaging.ussd_code_requests(), messaging.ussd_traffic() to proveandlaunch_app;
