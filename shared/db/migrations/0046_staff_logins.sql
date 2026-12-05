-- Logins made directly, without an email invitation. Platform email is off, so invitations never arrive; this lets
--  * an owner create a login for their own staff (Sales, Marketing lead, Marketing member), and
--  * platform staff create a login for anyone in any business (owners included) and for other platform staff,
-- with a temporary password the person must change at first sign-in. The temporary password expires after a few days.
-- A login is an email or a username. A username-only person gets an internal address under no-email.invalid
-- (a reserved domain that can never receive mail), so every existing "email is set" rule keeps holding.

alter table identity.users
  add column username citext unique check (username is null or username::text ~ '^[a-z0-9][a-z0-9._-]{2,39}$'),
  add column must_change_password boolean not null default false,
  add column temp_password_expires_at timestamptz,
  add constraint users_temp_password_expiry check (not must_change_password or temp_password_expires_at is not null);

-- Only an owner (for their own staff roles) or ProveAndLaunch creates a login. Row-level security already keeps an owner
-- inside their own business; this keeps salespeople and marketing from creating anyone, and owners from creating owners.
create or replace function identity.guard_user_insert() returns trigger
language plpgsql set search_path = pg_catalog, public, extensions as $$
declare r text := app.current_role();
begin
  -- No context: the sign-up and invitation functions, which run before anyone is signed in.
  if app.is_platform() or r = 'system' or r is null then return new; end if;
  if r = 'owner' then
    if new.role in ('sales', 'marketing_lead', 'marketing_member') then return new; end if;
    raise exception 'Only ProveAndLaunch can create owners or platform staff' using errcode = '42501';
  end if;
  raise exception 'Only an owner can create logins' using errcode = '42501';
end $$;
drop trigger if exists users_guard_insert on identity.users;
create trigger users_guard_insert before insert on identity.users for each row execute function identity.guard_user_insert();

-- Is this email or username used by anyone on ProveAndLaunch? Under a business's context RLS hides other businesses' people.
create or replace function identity.login_in_use(p_login text)
returns boolean language sql stable security definer set search_path = pg_catalog, public, extensions as $$
  select exists (select 1 from identity.users where email = lower(trim(p_login))::citext or username = lower(trim(p_login))::citext)
$$;

-- Sign-in accepts an email or a username, and needs to know about a temporary password.
drop function identity.login_lookup(text);
create function identity.login_lookup(p_email text)
returns table (id uuid, tenant_id uuid, role text, name text, password_hash text, mfa_enabled boolean, mfa_secret_enc text,
               status text, locked_until timestamptz, tenant_status text, tenant_require_mfa boolean,
               email text, must_change_password boolean, temp_password_expires_at timestamptz)
language sql stable security definer set search_path = pg_catalog, public, extensions as $$
  select u.id, u.tenant_id, u.role, u.name, u.password_hash, u.mfa_enabled, u.mfa_secret_enc, u.status, u.locked_until, t.status, coalesce(t.require_mfa, false),
         u.email::text, u.must_change_password, u.temp_password_expires_at
  from identity.users u left join identity.tenants t on t.id = u.tenant_id
  where u.email = lower(trim(p_email))::citext or u.username = lower(trim(p_email))::citext
$$;

-- A session never counts while its person still has to replace a temporary password.
drop function identity.session_lookup(text);
create function identity.session_lookup(p_token_hash text)
returns table (session_id uuid, user_id uuid, tenant_id uuid, role text, name text, email text, mfa_passed boolean,
               expires_at timestamptz, last_seen_at timestamptz, revoked_at timestamptz, user_status text, tenant_status text, mfa_enabled boolean,
               must_change_password boolean)
language sql stable security definer set search_path = pg_catalog, public, extensions as $$
  select s.id, u.id, u.tenant_id, u.role, u.name, u.email::text, s.mfa_passed, s.expires_at, s.last_seen_at, s.revoked_at, u.status, t.status, u.mfa_enabled,
         u.must_change_password
  from identity.sessions s join identity.users u on u.id = s.user_id left join identity.tenants t on t.id = u.tenant_id
  where s.token_hash = p_token_hash
$$;

-- The first-sign-in step: replaces the temporary password and ends every session (the half-signed-in one included), in one
-- statement. Only a live, fully verified (password, and code where needed) pending session of a person who still has a
-- temporary password can do it. Returns nothing when that isn't the case.
create or replace function identity.finish_password_change(p_session_id uuid, p_hash text)
returns table (user_id uuid, tenant_id uuid, role text)
language plpgsql volatile security definer set search_path = pg_catalog, public, extensions as $$
declare s identity.sessions; usr identity.users;
begin
  select * into s from identity.sessions where id = p_session_id for update;
  if not found or s.revoked_at is not null or s.expires_at <= now() or not s.mfa_passed then return; end if;
  update identity.users u set password_hash = p_hash, must_change_password = false, temp_password_expires_at = null, failed_attempts = 0, locked_until = null
    where u.id = s.user_id and u.status = 'active' and u.must_change_password and u.temp_password_expires_at > now()
    returning * into usr;
  if not found then return; end if;
  update identity.sessions set revoked_at = now() where identity.sessions.user_id = usr.id and revoked_at is null;
  return query select usr.id, usr.tenant_id, usr.role;
end $$;

revoke execute on function identity.login_lookup(text), identity.session_lookup(text), identity.login_in_use(text),
  identity.finish_password_change(uuid, text) from public;
grant execute on function identity.login_lookup(text), identity.session_lookup(text), identity.login_in_use(text),
  identity.finish_password_change(uuid, text) to proveandlaunch_app;
