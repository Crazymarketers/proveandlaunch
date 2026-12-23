-- SMS add-on and platform default routing (super admin update, 2026-12-08). Numbered 0076, after the highest number in
-- the open pull requests (0075_approvals_spend_invites_hardening in PR 76). Builds on 0068_products_and_branding (PR 69).
--
-- 1. SMS. identity.tenants.products gains an optional "sms" key: the texting add-on (carrier registration and texts to
--    people) inside Launch now and Run's agents later. It isn't an app, so "at least one product on" still means Prove,
--    Launch or Run, and a missing key means off (rows and code written before SMS keep working). Businesses that have
--    already started a texting registration keep texting: SMS starts on for them, off for everyone else.
-- 2. Product requests can ask for SMS.
-- 3. Platform default routing. integrations.default_routing holds one row: the source the platform uses for each kind of
--    data. integrations.routing.choices now holds only a business's own choices (overrides); anything it leaves out
--    follows the platform default, then the built-in default. Saved choices that equal the built-in default are
--    removed, so those businesses follow the platform default from now on (their route is unchanged today, because the
--    platform default starts empty). Platform only, like every routing table: businesses never see provider names.
--    integrations.route_for() reads business, then platform, then built-in, so calls change nothing else.

-- ---------- 1. SMS on the product switches ----------
create or replace function identity.valid_products(p jsonb) returns boolean
language sql immutable set search_path = pg_catalog as $$
  select coalesce(
    jsonb_typeof(p) = 'object'
    and (select array_agg(k order by k) from jsonb_object_keys(p) k where k <> 'sms') = array['launch','prove','run']
    and (not p ? 'sms' or jsonb_typeof(p->'sms') = 'boolean')
    and jsonb_typeof(p->'prove') = 'boolean' and jsonb_typeof(p->'launch') = 'boolean' and jsonb_typeof(p->'run') = 'boolean'
    and ((p->>'prove')::boolean or (p->>'launch')::boolean or (p->>'run')::boolean),
    false)
$$;
-- The constraint calls the function; re-check every row against the new definition.
alter table identity.tenants drop constraint tenants_products_valid;
update identity.tenants t set products = t.products || jsonb_build_object('sms',
  exists (select 1 from integrations.texting_registrations r where r.tenant_id = t.id) and ((t.products->>'launch')::boolean or (t.products->>'run')::boolean));
alter table identity.tenants alter column products set default '{"prove": false, "launch": true, "run": false, "sms": false}'::jsonb;
alter table identity.tenants add constraint tenants_products_valid check (identity.valid_products(products));

-- ---------- 2. Asking for SMS ----------
alter table identity.product_requests drop constraint product_requests_product_check;
alter table identity.product_requests add constraint product_requests_product_check check (product in ('prove','launch','run','sms'));

-- ---------- 3. Platform default routing ----------
create table integrations.default_routing (
  id boolean primary key default true check (id),
  choices jsonb not null default '{}'::jsonb check (jsonb_typeof(choices) = 'object'),
  updated_by uuid,
  updated_at timestamptz not null default now()
);
insert into integrations.default_routing(id) values (true);
alter table integrations.default_routing enable row level security;
alter table integrations.default_routing force row level security;
create policy platform_only on integrations.default_routing
  using ((select app.is_platform())) with check ((select app.is_platform()));
grant select, insert, update on integrations.default_routing to proveandlaunch_app;

-- A business's row keeps only what differs from the built-in default (the values of DEFAULT_ROUTE in
-- platform/integrations/routing.ts at the time of this migration).
update integrations.routing r set choices = (
  select coalesce(jsonb_object_agg(e.key, e.value), '{}'::jsonb) from jsonb_each(r.choices) e
  where not (e.key, e.value #>> '{}') in (('sig','TheirStack'),('con','Apollo → Lusha → treg'),('ver','treg'),('voice','Telnyx'),('ai','OpenAI')));

-- Business choice, then the platform default, then the built-in default (same built-ins as 0021).
create or replace function integrations.route_for(p_cap text)
returns text language sql stable security definer set search_path = pg_catalog, public, extensions as $$
  select coalesce((select choices ->> p_cap from integrations.routing where tenant_id = app.current_tenant()),
                  (select choices ->> p_cap from integrations.default_routing where id),
                  case p_cap when 'sig' then 'TheirStack' when 'con' then 'Apollo → Lusha → treg' when 'ver' then 'treg' else null end)
  where app.current_tenant() is not null
$$;
