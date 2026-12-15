-- One person, one account (security finding S-200, 2026-12-15): the same mailbox written another way no longer gets a
-- second account.
--
-- Before this, uniqueness compared the address as typed (lower-cased). Gmail ignores dots and anything after "+", so
-- name@gmail.com, n.a.me@gmail.com and name+trial2@gmail.com all reach one inbox but made three accounts: free trials
-- and credits again and again, and a way back in after being removed. Now every place that decides whether an address
-- already has an account compares identity.canonical_email() instead, and a trigger on identity.users refuses a second
-- account for the same mailbox whatever path inserts it (sign-up, invitations, owner-made logins, the console, seeds).
--
-- What we keep: the address as typed is still the one we email and the one people sign in with; the canonical form is
-- only for the duplicate check. Sign-up still never reveals that an address has an account (the typed address gets
-- "you already have an account" instead of a code, as since 0031).
--
-- Existing accounts that already share a mailbox are not merged or changed: the trigger only checks new accounts and
-- changed emails. The NOTICE at the end lists them so a person can decide; re-run the query in that block any time.
--
-- Numbered 0088: 0087 is the last on main and open PR 99 holds 0085 and 0086. Additive only: safe to apply before the
-- code ships (the functions it replaces keep their signatures).
-- Undo (re-create the old function bodies first, then drop the column): drop trigger users_one_per_mailbox on identity.users; drop function identity.guard_one_account_per_mailbox();
--       drop index identity.users_email_canonical; alter table identity.users drop column email_canonical;
--       then re-run the previous bodies of identity.email_in_use (0010), identity.login_in_use (0046),
--       identity.signup_start (0031), identity.invitation_accept (0010) and identity.signup_complete (0068);
--       drop function identity.canonical_email(text).

-- Adding the column rewrites identity.users under an exclusive lock, and sign-in and session lookups wait behind it.
-- If something else holds the table (a running backup's pg_dump), give up after 5 s instead of queueing everyone; apply
-- after the pre-migration backup and its restore check have finished (S-205).
set local lock_timeout = '5s';

-- ---------- 1. The rule ----------
-- Lower-case, trimmed, trailing dot of the domain dropped, then:
--   * every domain: anything from the first "+" in the local part is dropped. Gmail, Outlook/Hotmail/Live, iCloud,
--     Proton, Fastmail, Google Workspace and Microsoft 365 all deliver name+tag to name, and a real mailbox with a "+"
--     in its name is rare enough that refusing it is the safer mistake.
--   * gmail.com / googlemail.com: dots in the local part are dropped (Gmail ignores them) and googlemail becomes gmail.
--     Other providers' dots are real, so they stay.
--   * sister domains of one account become one: me.com and mac.com are icloud.com; protonmail.com, protonmail.ch and
--     pm.me are proton.me (one Proton username owns all four).
--   * Yahoo (yahoo.*, ymail.com, rocketmail.com): disposable addresses are nickname-keyword@, so anything from the
--     first "-" is dropped. Yahoo usernames can't contain "-", so no real account is merged with another.
--   * no-email.invalid (owner-made username logins, 0046) and shapes we can't read are left as they are.
-- immutable: the stored column below is generated from it. Changing the rule later means a new migration that drops and
-- re-adds the column so every row is recomputed.
create or replace function identity.canonical_email(p_email text)
returns text language plpgsql immutable strict parallel safe set search_path = pg_catalog as $$
declare
  e text := lower(btrim(p_email));
  at int := length(e) - position('@' in reverse(e)) + 1;  -- the last "@": a quoted local part may hold another one
  loc text; dom text;
begin
  if position('@' in e) = 0 then return e; end if;
  loc := left(e, at - 1);
  dom := rtrim(substr(e, at + 1), '.');
  if dom = '' or dom = 'no-email.invalid' then return e; end if;
  if dom = 'googlemail.com' then dom := 'gmail.com'; end if;
  if dom in ('me.com', 'mac.com') then dom := 'icloud.com'; end if;
  if dom in ('protonmail.com', 'protonmail.ch', 'pm.me') then dom := 'proton.me'; end if;
  loc := split_part(loc, '+', 1);
  if dom = 'gmail.com' then loc := replace(loc, '.', ''); end if;
  if dom ~ '^yahoo\.[a-z.]+$' or dom in ('ymail.com', 'rocketmail.com') then loc := split_part(loc, '-', 1); end if;
  -- "+tag@gmail.com" has no mailbox name left; keep it as typed rather than collapse unrelated odd addresses together.
  if loc = '' then return e; end if;
  return loc || '@' || dom;
end $$;
grant execute on function identity.canonical_email(text) to proveandlaunch_app;

-- ---------- 2. Stored on every account, indexed ----------
-- Generated, so it can never drift from the address and needs no backfill code: adding it computes every existing row.
alter table identity.users add column email_canonical text generated always as (identity.canonical_email(email::text)) stored;
-- Not unique: accounts that already share a mailbox (see the NOTICE) must not stop this migration. The trigger below
-- keeps new ones out.
create index users_email_canonical on identity.users(email_canonical);

-- ---------- 3. The backstop: one account per mailbox, whichever path inserts it ----------
-- security definer: RLS hides other businesses' people from an owner's context, and the duplicate may be in any business.
-- The advisory lock makes two sign-ups for the same mailbox at the same moment wait for each other, so both can't pass.
create or replace function identity.guard_one_account_per_mailbox() returns trigger
language plpgsql security definer set search_path = pg_catalog, public, extensions as $$
declare c text := identity.canonical_email(new.email::text);
begin
  if tg_op = 'UPDATE' and c = identity.canonical_email(old.email::text) then return new; end if;
  perform pg_advisory_xact_lock(hashtextextended('identity.users.email:' || c, 0));
  if exists (select 1 from identity.users u where u.email_canonical = c and u.id <> new.id) then
    raise exception 'This mailbox already has an account' using errcode = '23505', constraint = 'users_one_per_mailbox';
  end if;
  return new;
end $$;
revoke execute on function identity.guard_one_account_per_mailbox() from public;
create trigger users_one_per_mailbox before insert or update of email on identity.users
  for each row execute function identity.guard_one_account_per_mailbox();

-- ---------- 4. Every check that decides "already has an account" compares the mailbox ----------
-- Owner invites and the console's new-business owner (modules/identity/directory.ts emailTaken).
create or replace function identity.email_in_use(p_email text)
returns boolean language sql stable security definer set search_path = pg_catalog, public, extensions as $$
  select exists (select 1 from identity.users where email_canonical = identity.canonical_email(p_email))
$$;

-- Owner-made and console-made logins (modules/identity/staff-logins.ts loginInUse). Usernames stay an exact match.
create or replace function identity.login_in_use(p_login text)
returns boolean language sql stable security definer set search_path = pg_catalog, public, extensions as $$
  select exists (select 1 from identity.users
    where email_canonical = identity.canonical_email(p_login) or username = lower(trim(p_login))::citext)
$$;

-- Self sign-up (0031 body, with the mailbox compared). Still answers 'exists' only to the app, which shows the same
-- "check your email" page either way and emails the typed address "you already have an account".
create or replace function identity.signup_start(p_email text, p_name text, p_hash text, p_code_hash text, p_token_hash text, p_ip text,
  p_code_minutes int, p_flow_hours int, p_max_per_ip int)
returns text language plpgsql volatile security definer set search_path = pg_catalog, public, extensions as $$
declare e boolean;
begin
  if (select count(*) from identity.signups where ip = p_ip and created_at > now() - interval '1 hour') >= p_max_per_ip then return 'limited'; end if;
  e := exists (select 1 from identity.users where email_canonical = identity.canonical_email(p_email));
  insert into identity.signups(email, name, password_hash, token_hash, code_hash, code_expires_at, ip, expires_at, existing)
  values (lower(trim(p_email))::citext, trim(p_name), case when e then '' else p_hash end, p_token_hash, p_code_hash,
          now() + make_interval(mins => p_code_minutes), p_ip, now() + make_interval(hours => p_flow_hours), e);
  return case when e then 'exists' else 'ok' end;
end $$;

-- Two sign-ups for the same mailbox (name+1@, name+2@) can both be verified; only the first to finish makes a business
-- (0068 body, with the mailbox compared).
create or replace function identity.signup_complete(p_token_hash text, p_business text, p_slug text, p_industry text, p_team_size text,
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
  -- Same lock as the trigger, so a race between two sign-ups ends here with a clear answer, not a raised error.
  perform pg_advisory_xact_lock(hashtextextended('identity.users.email:' || identity.canonical_email(s.email::text), 0));
  if exists (select 1 from identity.users where email_canonical = identity.canonical_email(s.email::text)) then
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

-- Accepting an invitation (0010 body). The placeholder the console made for an invited owner is still claimed by its
-- exact address; any other account on the same mailbox means 'email_taken'.
create or replace function identity.invitation_accept(p_token_hash text, p_name text, p_hash text)
returns table (status text, user_id uuid, tenant_id uuid, role text)
language plpgsql volatile security definer set search_path = pg_catalog, public, extensions as $$
declare i identity.invitations; u uuid; tstatus text;
begin
  select * into i from identity.invitations where token_hash = p_token_hash for update;
  if not found or i.accepted_at is not null or i.revoked_at is not null or i.expires_at <= now() then
    return query select 'gone'::text, null::uuid, null::uuid, null::text; return;
  end if;
  select t.status into tstatus from identity.tenants t where t.id = i.tenant_id;
  if tstatus <> 'active' then return query select 'gone'::text, null::uuid, null::uuid, null::text; return; end if;
  perform pg_advisory_xact_lock(hashtextextended('identity.users.email:' || identity.canonical_email(i.email::text), 0));
  select id into u from identity.users where email = i.email;
  if u is not null then
    -- Only a placeholder made for this same invitation (an owner the console invited) can be claimed.
    update identity.users set name = trim(p_name), password_hash = p_hash, status = 'active'
      where id = u and identity.users.tenant_id = i.tenant_id and identity.users.status = 'invited' and identity.users.role = i.role;
    if not found then return query select 'email_taken'::text, null::uuid, null::uuid, null::text; return; end if;
  elsif exists (select 1 from identity.users where email_canonical = identity.canonical_email(i.email::text)) then
    return query select 'email_taken'::text, null::uuid, null::uuid, null::text; return;
  else
    insert into identity.users(tenant_id, email, name, role, password_hash, status)
      values (i.tenant_id, i.email, trim(p_name), i.role, p_hash, 'active') returning id into u;
  end if;
  update identity.invitations set accepted_at = now() where id = i.id;
  return query select 'ok'::text, u, i.tenant_id, i.role;
end $$;

-- ---------- 5. Report accounts that already share a mailbox (not merged: a person decides) ----------
do $$
declare r record; n int := 0;
begin
  for r in
    select email_canonical, count(*) accounts, array_agg(id order by created_at) ids
    from identity.users group by email_canonical having count(*) > 1
  loop
    n := n + 1;
    -- Ids only: the addresses are personal data and this output can end up in deploy logs.
    raise notice 'Accounts sharing one mailbox: % accounts, user ids %', r.accounts, r.ids;
  end loop;
  raise notice 'Mailboxes with more than one account: %', n;
end $$;
