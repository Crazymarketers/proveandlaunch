-- The owner chooses each person's services (asked for 2026-12-20: "everything should be determined by the admin").
--
-- identity.users.services is the list of services one person may use: sales, voice (calls), sms (texting), research,
-- marketing and agents (platform/identity/services.ts). Null means no limit, so everyone who exists today keeps exactly
-- what their role and their business's products give them; nothing changes until an owner switches something off.
-- Services only take access away: the role still decides department and whose data a person sees, and the app checks
-- the list on the server in can() and the request guard.
--
-- The database adds two guards, so the rule holds even if app code is wrong:
-- * only an owner of the same business (or the platform) can change someone's list, and never their own;
-- * an owner's list stays null (owners always have everything their business has), and the list only names known
--   services, each at most once.
-- identity.session_lookup now returns the list, so every request carries it without another query.
--
-- It also adds an index on the audit log by business, person and time, for the owner's per-person activity.
--
-- Numbered 0090: 0089 is the last on main (open PR 99 holds 0085 and 0086). Adding a nullable column with no default
-- is a catalog-only change in Postgres 16 (no table rewrite, no long lock).
-- Undo: drop trigger users_guard_services on identity.users; drop function identity.guard_services();
--       alter table identity.users drop constraint users_services_valid; drop function identity.services_valid(text[]);
--       re-run the identity.session_lookup definition from 0068_products_and_branding.sql;
--       alter table identity.users drop column services;
--       (the column holds only the owners' choices; dropping it gives everyone their role's full access back);
--       drop index platform.audit_log_tenant_actor_at;

-- Known services only, each at most once (a check can't hold a subquery, so the count lives in a small function).
create or replace function identity.services_valid(p text[]) returns boolean
language sql immutable set search_path = pg_catalog as $$
  select p is null or (p <@ array['sales','voice','sms','research','marketing','agents']::text[]
    and array_position(p, null) is null
    and cardinality(p) = (select count(distinct x) from unnest(p) x))
$$;
alter table identity.users add column services text[];
alter table identity.users add constraint users_services_valid check (identity.services_valid(services));

comment on column identity.users.services is
  'Services the owner gave this person (platform/identity/services.ts). Null = no limit. Only an owner or the platform changes it, never for themselves.';

-- Who may change a person's services. Mirrors guard_role_change (0036): the owner of the business, the platform, or the
-- system context (migrations, seeds); never the person themselves, and never across businesses (RLS already pins the
-- tenant, this repeats it so a future policy change can't open it).
create or replace function identity.guard_services() returns trigger
language plpgsql set search_path = pg_catalog, public, extensions as $$
declare r text := app.current_role();
begin
  if new.services is not distinct from old.services then return new; end if;
  -- Owners and platform staff always have everything their business has: a list on them would be ignored, so refuse it.
  if new.services is not null and new.role in ('owner', 'super_admin') then
    raise exception 'Owners always have every service their business has' using errcode = '42501';
  end if;
  if app.is_platform() or r = 'system' or r is null then return new; end if;
  if r <> 'owner' then raise exception 'Only an owner can choose someone''s services' using errcode = '42501'; end if;
  if new.id = app.current_user_id() then raise exception 'Nobody chooses their own services' using errcode = '42501'; end if;
  if new.tenant_id is distinct from app.current_tenant() then raise exception 'That person isn''t in your business' using errcode = '42501'; end if;
  return new;
end $$;
drop trigger if exists users_guard_services on identity.users;
create trigger users_guard_services before update of services on identity.users
  for each row execute function identity.guard_services();

-- Session lookup carries the person's services (same columns as 0068, plus services at the end).
drop function identity.session_lookup(text);
create function identity.session_lookup(p_token_hash text)
returns table (session_id uuid, user_id uuid, tenant_id uuid, role text, name text, email text, mfa_passed boolean,
               expires_at timestamptz, last_seen_at timestamptz, revoked_at timestamptz, user_status text, tenant_status text, mfa_enabled boolean,
               must_change_password boolean, products jsonb, services text[])
language sql stable security definer set search_path = pg_catalog, public, extensions as $$
  select s.id, u.id, u.tenant_id, u.role, u.name, u.email::text, s.mfa_passed, s.expires_at, s.last_seen_at, s.revoked_at, u.status, t.status, u.mfa_enabled,
         u.must_change_password, t.products, u.services
  from identity.sessions s join identity.users u on u.id = s.user_id left join identity.tenants t on t.id = u.tenant_id
  where s.token_hash = p_token_hash
$$;
revoke execute on function identity.session_lookup(text) from public;
grant execute on function identity.session_lookup(text) to proveandlaunch_app;

-- The owner's per-person activity (Activity filtered to one person, and the counts on Team → person) reads the audit
-- log by business, person and time. Without this index each look-up scans the business's whole log.
create index if not exists audit_log_tenant_actor_at on platform.audit_log(tenant_id, actor_user_id, at desc);
