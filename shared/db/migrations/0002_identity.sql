-- Identity: businesses (tenants), people, sessions and roles, with row-level security on every table. Everything else
-- refers to these ids, which is why identity comes first. The database itself refuses a role change made by the
-- person it applies to (guard below), so a bug in app code cannot let anyone raise their own role.
create table identity.tenants (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) between 1 and 200),
  slug text not null unique,
  industry text,
  team_size text,
  city text,
  status text not null default 'active' check (status in ('active','suspended','deleted')),
  plan_id uuid,
  seats int not null default 5 check (seats between 1 and 10000),
  created_at timestamptz not null default now(),
  suspended_at timestamptz,
  deleted_at timestamptz
);

create table identity.users (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid references identity.tenants(id),
  email citext not null unique,
  name text not null,
  role text not null check (role in ('super_admin','owner','cmo','sales')),
  password_hash text not null,
  mfa_secret_enc text,
  mfa_enabled boolean not null default false,
  status text not null default 'invited' check (status in ('invited','active','disabled')),
  failed_attempts int not null default 0,
  locked_until timestamptz,
  last_login_at timestamptz,
  created_at timestamptz not null default now(),
  -- Platform staff have no tenant; everyone else belongs to exactly one business.
  constraint users_tenant_matches_role check ((role = 'super_admin') = (tenant_id is null))
);
create index on identity.users(tenant_id);

create table identity.sessions (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid references identity.tenants(id),
  user_id uuid not null references identity.users(id) on delete cascade,
  token_hash text not null unique,
  mfa_passed boolean not null default false,
  ip text,
  user_agent text,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz
);
create index on identity.sessions(user_id);

create table identity.invitations (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  email citext not null,
  role text not null check (role in ('owner','cmo','sales')),
  token_hash text not null unique,
  invited_by uuid not null references identity.users(id),
  expires_at timestamptz not null,
  accepted_at timestamptz,
  created_at timestamptz not null default now()
);

create table identity.login_attempts (
  id bigserial primary key,
  tenant_id uuid,
  email citext not null,
  ip text,
  success boolean not null,
  at timestamptz not null default now()
);
create index on identity.login_attempts(email, at);
create index on identity.login_attempts(ip, at);

-- RLS
alter table identity.tenants enable row level security;
alter table identity.tenants force row level security;
create policy tenants_read on identity.tenants for select using (app.is_platform() or id = app.current_tenant());
create policy tenants_update on identity.tenants for update using (app.is_platform() or id = app.current_tenant()) with check (app.is_platform() or id = app.current_tenant());
create policy tenants_insert on identity.tenants for insert with check (app.is_platform());
create policy tenants_delete on identity.tenants for delete using (app.is_platform());

do $$
declare t text;
begin
  foreach t in array array['identity.users','identity.sessions','identity.invitations'] loop
    execute format('alter table %s enable row level security', t);
    execute format('alter table %s force row level security', t);
    execute format('create policy tenant_isolation on %s using (app.is_platform() or (tenant_id is not null and tenant_id = app.current_tenant())) with check (app.is_platform() or (tenant_id is not null and tenant_id = app.current_tenant()))', t);
  end loop;
end $$;

alter table identity.login_attempts enable row level security;
alter table identity.login_attempts force row level security;
create policy platform_only on identity.login_attempts using (app.is_platform()) with check (app.is_platform());

-- Nobody changes their own role, even if app code has a bug.
create or replace function identity.block_self_role_change() returns trigger language plpgsql as $$
begin
  if new.role is distinct from old.role and old.id = app.current_user_id() then
    raise exception 'You cannot change your own role' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger users_no_self_role_change before update on identity.users
  for each row execute function identity.block_self_role_change();

-- Lookups that must work before anyone is signed in. They return only what sign-in needs.
create or replace function identity.login_lookup(p_email text)
returns table (id uuid, tenant_id uuid, role text, name text, password_hash text, mfa_enabled boolean, mfa_secret_enc text,
               status text, locked_until timestamptz, tenant_status text)
language sql stable security definer set search_path = pg_catalog, public, extensions as $$
  select u.id, u.tenant_id, u.role, u.name, u.password_hash, u.mfa_enabled, u.mfa_secret_enc, u.status, u.locked_until, t.status
  from identity.users u left join identity.tenants t on t.id = u.tenant_id
  where u.email = lower(trim(p_email))::citext
$$;

create or replace function identity.session_lookup(p_token_hash text)
returns table (session_id uuid, user_id uuid, tenant_id uuid, role text, name text, email text, mfa_passed boolean,
               expires_at timestamptz, last_seen_at timestamptz, revoked_at timestamptz, user_status text, tenant_status text, mfa_enabled boolean)
language sql stable security definer set search_path = pg_catalog, public, extensions as $$
  select s.id, u.id, u.tenant_id, u.role, u.name, u.email::text, s.mfa_passed, s.expires_at, s.last_seen_at, s.revoked_at, u.status, t.status, u.mfa_enabled
  from identity.sessions s join identity.users u on u.id = s.user_id left join identity.tenants t on t.id = u.tenant_id
  where s.token_hash = p_token_hash
$$;

create or replace function identity.record_login_attempt(p_email text, p_ip text, p_success boolean)
returns void language sql volatile security definer set search_path = pg_catalog, public, extensions as $$
  insert into identity.login_attempts(email, ip, success, tenant_id)
  values (lower(trim(p_email))::citext, p_ip, p_success, (select tenant_id from identity.users where email = lower(trim(p_email))::citext));
$$;

create or replace function identity.recent_failures(p_email text, p_ip text, p_since timestamptz)
returns table (by_email int, by_ip int, last_failure timestamptz)
language sql stable security definer set search_path = pg_catalog, public, extensions as $$
  select
    (select count(*)::int from identity.login_attempts a where a.email = lower(trim(p_email))::citext and not a.success and a.at > p_since
       and a.at > coalesce((select max(at) from identity.login_attempts s where s.email = lower(trim(p_email))::citext and s.success), '-infinity')),
    (select count(*)::int from identity.login_attempts a where a.ip = p_ip and not a.success and a.at > p_since),
    (select max(at) from identity.login_attempts a where a.email = lower(trim(p_email))::citext and not a.success)
$$;

-- Session bookkeeping that runs before the request context exists.
create or replace function identity.touch_session(p_session_id uuid) returns void
language sql volatile security definer set search_path = pg_catalog, public, extensions as $$
  update identity.sessions set last_seen_at = now() where id = p_session_id and revoked_at is null;
$$;

create or replace function identity.create_session(p_user_id uuid, p_token_hash text, p_mfa_passed boolean, p_ip text, p_ua text, p_expires timestamptz)
returns uuid language sql volatile security definer set search_path = pg_catalog, public, extensions as $$
  insert into identity.sessions(tenant_id, user_id, token_hash, mfa_passed, ip, user_agent, expires_at)
  select tenant_id, id, p_token_hash, p_mfa_passed, p_ip, p_ua, p_expires from identity.users where id = p_user_id
  returning id;
$$;

create or replace function identity.revoke_session_by_hash(p_token_hash text) returns void
language sql volatile security definer set search_path = pg_catalog, public, extensions as $$
  update identity.sessions set revoked_at = now() where token_hash = p_token_hash and revoked_at is null;
$$;

create or replace function identity.mark_login(p_user_id uuid) returns void
language sql volatile security definer set search_path = pg_catalog, public, extensions as $$
  update identity.users set last_login_at = now(), failed_attempts = 0, locked_until = null where id = p_user_id;
$$;

grant select, insert, update, delete on identity.tenants, identity.users, identity.sessions, identity.invitations to proveandlaunch_app;
grant select, insert on identity.login_attempts to proveandlaunch_app;
grant usage on sequence identity.login_attempts_id_seq to proveandlaunch_app;
grant execute on function identity.login_lookup(text), identity.session_lookup(text), identity.record_login_attempt(text,text,boolean),
  identity.recent_failures(text,text,timestamptz), identity.touch_session(uuid), identity.create_session(uuid,text,boolean,text,text,timestamptz),
  identity.revoke_session_by_hash(text), identity.mark_login(uuid) to proveandlaunch_app;
revoke execute on all functions in schema identity from public;
grant execute on function identity.login_lookup(text), identity.session_lookup(text), identity.record_login_attempt(text,text,boolean),
  identity.recent_failures(text,text,timestamptz), identity.touch_session(uuid), identity.create_session(uuid,text,boolean,text,text,timestamptz),
  identity.revoke_session_by_hash(text), identity.mark_login(uuid) to proveandlaunch_app;
