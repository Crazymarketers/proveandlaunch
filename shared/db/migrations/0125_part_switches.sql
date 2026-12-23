-- Switches that pass down: super admin -> reseller -> company -> person, and the release switch (asked for 2026-12-22:
-- "super admin can turn on or off what the reseller can see, reseller can turn on or off what the companies can see,
-- the company can turn on or off what the users can see ... this way we can release product as it's complete").
--
-- A "part" is a product or a piece of one, named in platform/identity/parts.ts: 'launch', 'launch.sales',
-- 'launch.sales.inbox'. Switching a part off switches off everything under it. Four lists of what is off are added up:
--   1. identity.part_releases   (super admin, for everyone): on, soon or off. No row means on.
--   2. identity.business_parts  (super admin, one business). A reseller's customers don't get what it doesn't have.
--   3. identity.customer_parts  (a reseller's owner): off for all its customers (customer_tenant_id null) or for one.
--   4. identity.users.parts_off (a company's owner, one person).
-- Each list only takes away; products, roles and services still decide first.
-- One person can also hold several roles at once (asked for 2026-12-22: "all these people can be one person based on the
-- feature we switch on or off"): identity.users.also_roles, set by their owner. Each request still runs as exactly one
-- of them (platform/identity/jobs.ts), so every department policy keeps working on app.current_role() unchanged. Nothing is off for anyone when this ships
-- except the parts that aren't built yet, which nobody can open today either, so no customer loses anything.
--
-- identity.parts_off_for() adds up 1-3 for a business, walking up the reseller tree (at most three levels, 0121).
-- identity.session_lookup returns the sum with every request, so a change applies on the next click with no extra
-- query. messaging.feature_on() asks it too, so the API, SMPP, voice, email, USSD and bills stop at the gateway and in
-- scheduled jobs, not only on the site. A suspended reseller's own switches stop applying, like its prices (S-401).
--
-- Writes: 1 and 2 by the platform only; 3 only by an active reseller's owner for its own customers; 4 only by the
-- owner, never for themselves or another owner (guard trigger, as for services in 0090).
--
-- Adding a nullable column with no default is catalog-only (no rewrite, no long lock).
-- Undo:
--   re-run identity.session_lookup from 0098, messaging.feature_on and messaging.my_features_off from 0098,
--   identity.sms_sender_role from 0106; drop function messaging.feature_part(text);
--   drop trigger users_guard_parts on identity.users; drop function identity.guard_parts();
--   alter table identity.users drop column parts_off; alter table identity.users drop column also_roles;
--   drop function identity.parts_off(uuid); drop function identity.tenants_without_part(text);
--   drop function identity.part_on(uuid, text); drop function identity.parts_off_for(uuid);
--   drop function identity.parts_off_named(uuid);
--   drop table identity.customer_parts; drop table identity.business_parts; drop table identity.part_releases;
--   drop function identity.parts_valid(text[]);
--   (the tables hold only the switches; dropping them gives everyone back what their product, role and services allow).

-- The shape of a list, not the names: the catalogue lives in the app, and a key it no longer knows switches off nothing.
create function identity.parts_valid(p text[]) returns boolean
language sql immutable set search_path = pg_catalog as $$
  select p is null or (cardinality(p) <= 100 and array_position(p, null) is null
    and not exists (select 1 from unnest(p) x where char_length(x) > 60 or x !~ '^[a-z]+([.][a-z_]+)*$'))
$$;

-- ---------- 1. Releases ----------

create table identity.part_releases (
  key text primary key check (identity.parts_valid(array[key])),
  -- soon: owners see it greyed out and nobody can open it. off: nobody sees it at all.
  state text not null check (state in ('on', 'soon', 'off')),
  updated_by uuid,
  updated_at timestamptz not null default now()
);
alter table identity.part_releases enable row level security;
alter table identity.part_releases force row level security;
-- Platform-only: a business learns its own result through session_lookup, never which products we are holding back.
create policy part_releases_platform on identity.part_releases for all using ((select app.is_platform())) with check ((select app.is_platform()));
grant select, insert, update on identity.part_releases to proveandlaunch_app;

-- What isn't finished today. A part stays here until the super admin releases it, even once its code is in.
insert into identity.part_releases(key, state) values
  ('run.agent', 'soon'), ('run.agent.dental', 'soon'), ('run.agent.home_services', 'soon'), ('run.agent.property', 'soon'),
  ('run.agent.ecommerce', 'soon'), ('run.agent.legal', 'soon'), ('run.agent.medical', 'soon'), ('run.agent.hiring', 'soon'),
  ('voice', 'soon'), ('voice.numbers', 'soon'), ('voice.phone_menus', 'soon'), ('voice.queues', 'soon'), ('voice.desk', 'soon'),
  ('voice.dialer', 'soon'), ('voice.wallboard', 'soon'), ('voice.records', 'soon');

-- ---------- 2. One business ----------

create table identity.business_parts (
  tenant_id uuid primary key references identity.tenants(id),
  off text[] not null default '{}' check (identity.parts_valid(off)),
  note text check (char_length(note) <= 500),
  updated_by uuid not null,
  updated_at timestamptz not null default now()
);
alter table identity.business_parts enable row level security;
alter table identity.business_parts force row level security;
-- Platform-only, because the note is the staff's own (as for messaging.business_features, S-280).
create policy business_parts_platform on identity.business_parts for all using ((select app.is_platform())) with check ((select app.is_platform()));
grant select, insert, update on identity.business_parts to proveandlaunch_app;

-- ---------- 3. A reseller's customers ----------

create table identity.customer_parts (
  tenant_id uuid not null references identity.tenants(id),          -- the reseller
  customer_tenant_id uuid references identity.tenants(id),          -- null: every customer it has or gets
  off text[] not null default '{}' check (identity.parts_valid(off)),
  updated_by uuid not null,
  updated_at timestamptz not null default now(),
  unique nulls not distinct (tenant_id, customer_tenant_id),
  check (customer_tenant_id is distinct from tenant_id)
);
create index customer_parts_customer on identity.customer_parts(customer_tenant_id);
alter table identity.customer_parts enable row level security;
alter table identity.customer_parts force row level security;
-- The reseller's owner reads its own lines; a customer reads none (it only sees what it can open).
create policy customer_parts_read on identity.customer_parts for select
  using ((select app.is_platform()) or (tenant_id = (select app.current_tenant()) and (select app.current_role()) = 'owner'));
create policy customer_parts_insert on identity.customer_parts for insert
  with check (tenant_id = (select app.current_tenant()) and (select app.current_role()) = 'owner'
    and updated_by = (select app.current_user_id()) and billing.my_customer(customer_tenant_id));
create policy customer_parts_update on identity.customer_parts for update
  using (tenant_id = (select app.current_tenant()) and (select app.current_role()) = 'owner')
  with check (tenant_id = (select app.current_tenant()) and updated_by = (select app.current_user_id()) and billing.my_customer(customer_tenant_id));
grant select, insert on identity.customer_parts to proveandlaunch_app;
grant update (off, updated_by, updated_at) on identity.customer_parts to proveandlaunch_app;

-- ---------- 4. One person ----------

alter table identity.users add column parts_off text[] constraint users_parts_off_valid check (identity.parts_valid(parts_off));
comment on column identity.users.parts_off is
  'Parts the owner switched off for this person (platform/identity/parts.ts). Null = none. Only an owner or the platform changes it, never for themselves.';

-- The other roles an owner switched on for this person, beside users.role (their main one).
alter table identity.users add column also_roles text[] constraint users_also_roles_valid check (also_roles is null or
  (also_roles <@ array['sales','sales_manager','co_admin_sales','research','co_admin_research','marketing_member','marketing_lead']::text[]
   and array_position(also_roles, null) is null and cardinality(also_roles) between 1 and 3));
comment on column identity.users.also_roles is
  'Other roles this person holds (platform/identity/jobs.ts). Null = only users.role. Only an owner or the platform changes it, never for themselves.';

create function identity.guard_parts() returns trigger
language plpgsql set search_path = pg_catalog, public, extensions as $$
declare r text := app.current_role();
begin
  if new.parts_off is not distinct from old.parts_off and new.also_roles is not distinct from old.also_roles then return new; end if;
  if (new.parts_off is not null or new.also_roles is not null) and new.role in ('owner', 'super_admin') then
    raise exception 'Owners always have every part their business has' using errcode = '42501';
  end if;
  if app.is_platform() or r = 'system' or r is null then return new; end if;
  if r <> 'owner' then raise exception 'Only an owner can choose what someone sees' using errcode = '42501'; end if;
  if new.id = app.current_user_id() then raise exception 'Nobody chooses what they see themselves' using errcode = '42501'; end if;
  if new.tenant_id is distinct from app.current_tenant() then raise exception 'That person isn''t in your business' using errcode = '42501'; end if;
  return new;
end $$;
create trigger users_guard_parts before update of parts_off, also_roles on identity.users
  for each row execute function identity.guard_parts();

-- A new role starts clean, whoever changes it (Team → person, or the super admin moving ownership). Without this a list
-- left on someone while they were owner would come back, unseen, when they stop being one (finding S-424).
create function identity.reset_switches_on_role() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  if new.role is distinct from old.role then new.services := null; new.parts_off := null; new.also_roles := null; end if;
  return new;
end $$;
create trigger users_reset_switches before update of role on identity.users
  for each row execute function identity.reset_switches_on_role();

-- ---------- Adding the lists up ----------

-- What was switched off for one business by name: its own list, and for each reseller above it that reseller's lists
-- and own list. Kept apart from releases, so a part someone switched off isn't still advertised as "Soon". Neither this
-- nor the next two are granted to the app: they would answer about any business. The app uses the functions after them.
create function identity.parts_off_named(p_tenant uuid) returns text[]
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v text[] := '{}'; cur uuid := p_tenant; up uuid; hops int := 0;
begin
  -- The tree is at most three levels deep and never loops (billing.guard_reseller_tree); the count is a second stop.
  while cur is not null and hops < 5 loop
    v := v || coalesce((select b.off from identity.business_parts b where b.tenant_id = cur), '{}');
    -- The parent whatever its state: suspending a reseller must never give its customers back what the super admin
    -- switched off above them (finding S-423). Only the reseller's own choices stop applying while it isn't active.
    select c.reseller_tenant_id into up from billing.reseller_customers c where c.tenant_id = cur;
    if up is not null and up = billing.reseller_of(cur) then
      v := v || coalesce((select array_agg(x) from identity.customer_parts c cross join unnest(c.off) x
                           where c.tenant_id = up and (c.customer_tenant_id is null or c.customer_tenant_id = cur)), '{}');
    end if;
    cur := up; hops := hops + 1;
  end loop;
  return coalesce((select array_agg(distinct x order by x) from unnest(v) x), '{}');
end $$;
revoke all on function identity.parts_off_named(uuid) from public;

-- Everything off for a business: the above plus what isn't released.
create function identity.parts_off_for(p_tenant uuid) returns text[]
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(array_agg(x order by x), '{}') from (
    select unnest(identity.parts_off_named(p_tenant)) x union select r.key from identity.part_releases r where r.state <> 'on') a
$$;
revoke all on function identity.parts_off_for(uuid) from public;

-- Whether one part is on for a business: neither it nor anything above it in the tree is off.
create function identity.part_on(p_tenant uuid, p_key text) returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select not exists (select 1 from unnest(identity.parts_off_for(p_tenant)) o where p_key = o or starts_with(p_key, o || '.'))
$$;
revoke all on function identity.part_on(uuid, text) from public;

-- The same sum for the app: the platform and scheduled work about any business, a person only about their own, and a
-- reseller about its own customers (to show what a customer ends up with).
create function identity.parts_off(p_tenant uuid) returns text[]
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not (app.is_platform() or coalesce(p_tenant = app.current_tenant(), false)
          or (coalesce(app.current_role() = 'owner', false) and p_tenant is not null and billing.my_customer(p_tenant))) then
    raise exception 'not your business' using errcode = '42501';
  end if;
  return identity.parts_off_for(p_tenant);
end $$;
revoke all on function identity.parts_off(uuid) from public;
grant execute on function identity.parts_off(uuid) to proveandlaunch_app;

-- The businesses a scheduled job must skip because the part it works for is off. One question for the whole run.
create function identity.tenants_without_part(p_key text) returns setof uuid
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not app.is_platform() then raise exception 'platform only' using errcode = '42501'; end if;
  return query select t.id from identity.tenants t where t.status = 'active' and not identity.part_on(t.id, p_key);
end $$;
revoke all on function identity.tenants_without_part(text) from public;
grant execute on function identity.tenants_without_part(text) to proveandlaunch_app;

-- ---------- Every request carries the result ----------

drop function identity.session_lookup(text);
create function identity.session_lookup(p_token_hash text)
returns table (session_id uuid, user_id uuid, tenant_id uuid, role text, name text, email text, mfa_passed boolean,
               expires_at timestamptz, last_seen_at timestamptz, revoked_at timestamptz, user_status text, tenant_status text, mfa_enabled boolean,
               must_change_password boolean, products jsonb, services text[],
               idle_minutes int, staff_perms text[], staff_level smallint, parts_off text[], parts_soon text[], also_roles text[])
language sql stable security definer set search_path = pg_catalog, public, extensions as $$
  select s.id, u.id, u.tenant_id, u.role, u.name, u.email::text, s.mfa_passed, s.expires_at, s.last_seen_at, s.revoked_at, u.status, t.status, u.mfa_enabled,
         u.must_change_password, t.products, u.services,
         -- Staff: the staff figure. Business people: their owner's choice, never above today's ceiling, else the default.
         case when u.role = 'super_admin' then ss.staff_idle_minutes
              -- (coalesce first: least() skips nulls, so least(null, max) would be the max, not the default.)
              else least(coalesce(t.idle_minutes, ss.idle_minutes), ss.business_max_minutes) end,
         sr.perms, sr.level,
         -- What is off for the business, plus what the owner switched off for this person (a stale list on someone later
         -- made owner is ignored). Null for platform staff, who have no business.
         case when u.tenant_id is not null then
           pt.named || coalesce((select array_agg(r.key) from identity.part_releases r where r.state <> 'on'), '{}') end,
         -- What is coming, for the greyed "Soon" entries: not the parts someone above switched off for them.
         case when u.tenant_id is not null then
           coalesce((select array_agg(r.key order by r.key) from identity.part_releases r where r.state = 'soon'
                      and not exists (select 1 from unnest(pt.named) o where r.key = o or starts_with(r.key, o || '.'))), '{}') end,
         -- A list left on someone later made owner is ignored: owners have everything already.
         case when u.role not in ('owner', 'super_admin') then u.also_roles end
  from identity.sessions s join identity.users u on u.id = s.user_id left join identity.tenants t on t.id = u.tenant_id
  cross join identity.session_settings ss
  left join identity.staff_roles sr on sr.id = u.staff_role_id and u.role = 'super_admin'
  cross join lateral (select identity.parts_off_named(u.tenant_id) || case when u.role = 'owner' then '{}'::text[] else coalesce(u.parts_off, '{}') end named) pt
  where s.token_hash = p_token_hash
$$;
revoke execute on function identity.session_lookup(text) from public;
grant execute on function identity.session_lookup(text) to proveandlaunch_app;

-- ---------- Messaging: the same switches at the gateway and in scheduled jobs ----------

-- The part each SMS feature (0098) belongs to. top_up and exports belong to none: money and wallet records stay open
-- whatever is switched off (delivery report downloads are refused by their own page and job).
create function messaging.feature_part(p_feature text) returns text
language sql immutable set search_path = pg_catalog as $$
  select case p_feature
    when 'web' then 'messaging' when 'repeats' then 'messaging' when 'scheduling' then 'messaging'
    when 'api' then 'messaging.developers' when 'smpp' then 'messaging.developers' when 'webhooks' then 'messaging.developers'
    when 'address_book' then 'messaging.contacts' when 'voice' then 'messaging.voice' when 'email' then 'messaging.email'
    when 'bills' then 'messaging.bills' when 'ussd' then 'messaging.ussd' end
$$;
revoke all on function messaging.feature_part(text) from public;

create or replace function messaging.feature_on(p_tenant uuid, p_feature text) returns boolean
language sql stable security definer set search_path = pg_catalog, public as $$
  select not exists (select 1 from messaging.business_features f where f.tenant_id = p_tenant and p_feature = any(f.off))
     and (messaging.feature_part(p_feature) is null or identity.part_on(p_tenant, messaging.feature_part(p_feature)))
$$;

create or replace function messaging.my_features_off() returns text[]
language sql stable security definer set search_path = pg_catalog, public as $$
  with parts as materialized (select identity.parts_off_for(app.current_tenant()) off)
  select coalesce(array_agg(f), '{}') from unnest(array['web','api','smpp','address_book','repeats','scheduling','webhooks','exports','top_up','voice','email','bills','ussd']) f, parts
   where exists (select 1 from messaging.business_features b where b.tenant_id = app.current_tenant() and f = any(b.off))
      or exists (select 1 from unnest(parts.off) o where messaging.feature_part(f) = o or starts_with(messaging.feature_part(f), o || '.'))
$$;

-- A person's own API and SMPP sign-in stops too when the owner switched Developers off for them (0106 checks services).
create or replace function identity.sms_sender_role(p_tenant uuid, p_user uuid) returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select u.role from identity.users u join identity.tenants t on t.id = u.tenant_id
   where u.id = p_user and u.tenant_id = p_tenant and u.status = 'active' and t.status = 'active'
     and (u.services is null or 'sms' = any(u.services))
     and (u.role = 'owner' or u.parts_off is null or not u.parts_off && array['messaging', 'messaging.developers'])
$$;
