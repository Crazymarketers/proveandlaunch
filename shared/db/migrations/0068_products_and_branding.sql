-- Products, entitlements and the branded app (Run agents, Stage 1; docs/agents-gap-map.md). Numbered 0068, after PR 67's
-- 0066_rls_initplan_and_indexes and 0067_verified_send_address.
--
-- 1. Products. identity.tenants.products was {"ideas": bool, "sales": bool} (0008) and nothing checked it. It becomes
--    {"prove": bool, "launch": bool, "run": bool}: Prove is research, Launch is sales, Run is agents. Existing switches
--    keep their values (ideas -> prove, sales -> launch), Run starts off. A check constraint keeps exactly those three
--    keys, all booleans, at least one on. Only the platform changes them (identity.guard_tenant_update, 0031).
--    The app now checks them on the server for every page, action and API route (platform/identity/entitlements.ts).
-- 2. session_lookup also returns the business's products, so the check costs no extra query per request.
-- 3. run_intake: the industry and result a business picked for Run at sign-up (or the super admin picked for it).
-- 4. signup_complete takes the products chosen on "What are you here for?" and the Run industry and result.
-- 5. identity.product_requests: an owner asks for another product from Billing; only the platform decides.
-- 6. business.branding: the white-label app. The owner sets the app name, logo and colours. Only the platform sets the
--    custom domain, whether it is live, and the "Powered by" line. business.brand_for_host() is the one way a signed-out
--    visitor's request reads a brand, and only for a live domain of an active business.
-- Policies are written with (select app.x()) so they are worked out once per query (tests/db/rls-initplan.test.ts).

-- ---------- 1. Products ----------
create or replace function identity.valid_products(p jsonb) returns boolean
language sql immutable set search_path = pg_catalog as $$
  select coalesce(
    jsonb_typeof(p) = 'object'
    and (select array_agg(k order by k) from jsonb_object_keys(p) k) = array['launch','prove','run']
    and jsonb_typeof(p->'prove') = 'boolean' and jsonb_typeof(p->'launch') = 'boolean' and jsonb_typeof(p->'run') = 'boolean'
    and ((p->>'prove')::boolean or (p->>'launch')::boolean or (p->>'run')::boolean),
    false)
$$;

alter table identity.tenants alter column products drop default;
update identity.tenants set products = jsonb_build_object(
  'prove',  coalesce((products->>'prove')::boolean, (products->>'ideas')::boolean, false),
  'launch', coalesce((products->>'launch')::boolean, (products->>'sales')::boolean, true),
  'run',    coalesce((products->>'run')::boolean, false));
-- A business with everything off could never sign in to anything; the console always kept one on, so this is a guard only.
update identity.tenants set products = jsonb_set(products, '{launch}', 'true')
  where not ((products->>'prove')::boolean or (products->>'launch')::boolean or (products->>'run')::boolean);
alter table identity.tenants alter column products set default '{"prove": false, "launch": true, "run": false}'::jsonb;
alter table identity.tenants add constraint tenants_products_valid check (identity.valid_products(products));

-- ---------- 3. Run intake ----------
alter table identity.tenants add column run_intake jsonb;
alter table identity.tenants add constraint tenants_run_intake_valid check (
  run_intake is null or (
    jsonb_typeof(run_intake) = 'object' and run_intake ?& array['industry','result']
    and jsonb_typeof(run_intake->'industry') = 'string' and jsonb_typeof(run_intake->'result') = 'string'
    and length(run_intake->>'industry') between 1 and 60 and length(run_intake->>'result') between 1 and 80));

-- ---------- 2. Session lookup carries the products ----------
drop function identity.session_lookup(text);
create function identity.session_lookup(p_token_hash text)
returns table (session_id uuid, user_id uuid, tenant_id uuid, role text, name text, email text, mfa_passed boolean,
               expires_at timestamptz, last_seen_at timestamptz, revoked_at timestamptz, user_status text, tenant_status text, mfa_enabled boolean,
               must_change_password boolean, products jsonb)
language sql stable security definer set search_path = pg_catalog, public, extensions as $$
  select s.id, u.id, u.tenant_id, u.role, u.name, u.email::text, s.mfa_passed, s.expires_at, s.last_seen_at, s.revoked_at, u.status, t.status, u.mfa_enabled,
         u.must_change_password, t.products
  from identity.sessions s join identity.users u on u.id = s.user_id left join identity.tenants t on t.id = u.tenant_id
  where s.token_hash = p_token_hash
$$;
revoke execute on function identity.session_lookup(text) from public;
grant execute on function identity.session_lookup(text) to proveandlaunch_app;

-- ---------- 4. Sign-up chooses the products ----------
drop function identity.signup_complete(text, text, text, text, text, text, uuid, int, text, text);
create function identity.signup_complete(p_token_hash text, p_business text, p_slug text, p_industry text, p_team_size text,
  p_plan_key text, p_plan_id uuid, p_seats int, p_invite_email text, p_invite_token_hash text, p_products jsonb, p_run_intake jsonb)
returns table (status text, tenant_id uuid, user_id uuid, invitation_id uuid)
language plpgsql volatile security definer set search_path = pg_catalog, public, extensions as $$
declare s identity.signups; t uuid; u uuid; i uuid;
begin
  if not identity.valid_products(p_products) then raise exception 'Choose at least one product' using errcode = '22023'; end if;
  -- Run's industry and result only when Run is chosen (the table's own check validates the shape).
  if not (p_products->>'run')::boolean then p_run_intake := null; end if;
  select * into s from identity.signups where token_hash = p_token_hash for update;
  if not found or s.expires_at <= now() or s.completed_at is not null or s.verified_at is null then
    return query select 'gone'::text, null::uuid, null::uuid, null::uuid; return;
  end if;
  if exists (select 1 from identity.tenants where lower(name) = lower(trim(p_business)) and identity.tenants.status <> 'deleted') then
    return query select 'name_taken'::text, null::uuid, null::uuid, null::uuid; return;
  end if;
  if exists (select 1 from identity.users where email = s.email) then
    return query select 'email_taken'::text, null::uuid, null::uuid, null::uuid; return;
  end if;
  insert into identity.tenants(name, slug, industry, team_size, plan_key, plan_id, seats, products, run_intake)
    values (trim(p_business), p_slug, p_industry, p_team_size, p_plan_key, p_plan_id, p_seats, p_products, p_run_intake) returning id into t;
  insert into identity.users(tenant_id, email, name, role, password_hash, status)
    values (t, s.email, s.name, 'owner', s.password_hash, 'active') returning id into u;
  if p_invite_email is not null then
    insert into identity.invitations(tenant_id, email, role, token_hash, invited_by, expires_at)
      values (t, lower(trim(p_invite_email))::citext, 'sales', p_invite_token_hash, u, now() + interval '7 days') returning id into i;
  end if;
  update identity.signups set completed_at = now(), password_hash = '!' where id = s.id;
  return query select 'ok'::text, t, u, i;
end $$;
revoke execute on function identity.signup_complete(text, text, text, text, text, text, uuid, int, text, text, jsonb, jsonb) from public;
grant execute on function identity.signup_complete(text, text, text, text, text, text, uuid, int, text, text, jsonb, jsonb) to proveandlaunch_app;

-- ---------- 5. Asking for another product ----------
-- No free text: the row says which product, who asked and who decided. Owners insert pending rows for themselves;
-- only the platform decides (approving turns the product on through the console command, in the same transaction).
create table identity.product_requests (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id) on delete cascade,
  product text not null check (product in ('prove','launch','run')),
  status text not null default 'pending' check (status in ('pending','approved','declined')),
  requested_by uuid not null references identity.users(id),
  requested_at timestamptz not null default now(),
  decided_by uuid,
  decided_at timestamptz,
  check ((status = 'pending') = (decided_at is null))
);
create unique index product_requests_one_pending on identity.product_requests(tenant_id, product) where status = 'pending';
create index product_requests_pending on identity.product_requests(requested_at) where status = 'pending';
alter table identity.product_requests enable row level security;
alter table identity.product_requests force row level security;
create policy tenant_isolation on identity.product_requests
  using ((select app.is_platform()) or tenant_id = (select app.current_tenant()))
  with check ((select app.is_platform()) or tenant_id = (select app.current_tenant()));
create policy owner_asks on identity.product_requests as restrictive for insert to public
  with check ((select app.is_platform()) or ((select app.current_role()) = 'owner' and status = 'pending' and requested_by = (select app.current_user_id())));
create policy platform_decides on identity.product_requests as restrictive for update to public
  using ((select app.is_platform())) with check ((select app.is_platform()));
create policy nobody_deletes on identity.product_requests as restrictive for delete to public using (false);
grant select, insert, update on identity.product_requests to proveandlaunch_app;

-- ---------- 6. The branded app ----------
create table business.branding (
  tenant_id uuid primary key references identity.tenants(id) on delete cascade,
  -- Shown instead of the platform's name in the menu, the page title and the sign-in page. Null = the platform's own look.
  app_name text check (app_name is null or (length(app_name) between 1 and 40 and app_name !~ '[[:cntrl:]<>]')),
  -- PNG, JPEG or WebP only (never SVG, which can carry script), at most 100 KB. The app checks the file's own bytes too.
  logo_mime text check (logo_mime in ('image/png','image/jpeg','image/webp')),
  logo bytea check (logo is null or octet_length(logo) between 1 and 102400),
  brand_colour text not null default '#111111' check (brand_colour ~ '^#[0-9A-F]{6}$'),
  accent_colour text not null default '#D5F500' check (accent_colour ~ '^#[0-9A-F]{6}$'),
  -- Platform only: the company's own address (app.brightsmile.com), whether it is live, and the "Powered by" line
  -- (null follows the platform default in admin.platform_settings 'branding.powered_by').
  custom_domain citext unique check (custom_domain is null or (length(custom_domain) <= 253
    and custom_domain ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$')),
  domain_status text not null default 'none' check (domain_status in ('none','pending','live')),
  powered_by boolean,
  updated_at timestamptz not null default now(),
  updated_by uuid,
  check ((logo is null) = (logo_mime is null)),
  check ((custom_domain is null) = (domain_status = 'none'))
);
alter table business.branding enable row level security;
alter table business.branding force row level security;
create policy tenant_isolation on business.branding
  using ((select app.is_platform()) or tenant_id = (select app.current_tenant()))
  with check ((select app.is_platform()) or tenant_id = (select app.current_tenant()));
create policy owner_writes on business.branding as restrictive for insert to public
  with check ((select app.is_platform()) or (select app.current_role()) = 'owner');
create policy owner_updates on business.branding as restrictive for update to public
  using ((select app.is_platform()) or (select app.current_role()) = 'owner') with check ((select app.is_platform()) or (select app.current_role()) = 'owner');
create policy nobody_deletes on business.branding as restrictive for delete to public using ((select app.is_platform()));
grant select, insert, update, delete on business.branding to proveandlaunch_app;

-- An owner can never set or change the domain, its status or the Powered by line, even by writing the table directly.
create or replace function business.guard_branding() returns trigger
language plpgsql set search_path = pg_catalog, public, extensions as $$
declare r text := app.current_role();
begin
  if app.is_platform() or r = 'system' then return new; end if;
  if tg_op = 'INSERT' then
    if new.custom_domain is not null or new.domain_status <> 'none' or new.powered_by is not null then
      raise exception 'Only ProveAndLaunch can change that' using errcode = '42501';
    end if;
  elsif new.custom_domain is distinct from old.custom_domain or new.domain_status is distinct from old.domain_status
     or new.powered_by is distinct from old.powered_by or new.tenant_id is distinct from old.tenant_id then
    raise exception 'Only ProveAndLaunch can change that' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger guard_branding before insert or update on business.branding for each row execute function business.guard_branding();

-- The platform default for the Powered by line (the person's choice; on until they decide otherwise).
insert into admin.platform_settings(key, value) values ('branding.powered_by', 'true'::jsonb) on conflict (key) do nothing;

-- A signed-out visitor on a company's own domain: which business it is and how it looks. Only a live domain of an active
-- business answers; nothing else about the business is returned.
create or replace function business.brand_for_host(p_host text)
returns table (tenant_id uuid, app_name text, logo_mime text, logo bytea, brand_colour text, accent_colour text, powered_by boolean)
language sql stable security definer set search_path = pg_catalog, public, extensions as $$
  select b.tenant_id, b.app_name, b.logo_mime, b.logo, b.brand_colour, b.accent_colour,
         coalesce(b.powered_by, (select (s.value)::text::boolean from admin.platform_settings s where s.key = 'branding.powered_by'), true)
  from business.branding b join identity.tenants t on t.id = b.tenant_id
  where b.custom_domain = lower(p_host)::citext and b.domain_status = 'live' and t.status = 'active'
$$;
revoke execute on function business.brand_for_host(text) from public;
grant execute on function business.brand_for_host(text) to proveandlaunch_app;

-- The platform default, readable by a signed-in business (its own row's powered_by may be null).
create or replace function business.powered_by_default() returns boolean
language sql stable security definer set search_path = pg_catalog, public, extensions as $$
  select coalesce((select (s.value)::text::boolean from admin.platform_settings s where s.key = 'branding.powered_by'), true)
$$;
revoke execute on function business.powered_by_default() from public;
grant execute on function business.powered_by_default() to proveandlaunch_app;
