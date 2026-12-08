-- Per-account, expiring two-step exemption, for test and demo accounts only (asked for 2026-12-08 so the five demo
-- accounts can sign in without an authenticator while the person tests the live platform).
--
-- * identity.users.mfa_exempt_until: while it is in the future, sign-in skips the two-step step for that one account,
--   whatever its role or its business's "require two-step" setting. Null (the default) or a past time means the usual
--   rule applies again by itself.
-- * Only the database owner can set it (Supabase SQL editor, `set local role proveandlaunch_owner`). The app role can
--   never set it, not even with platform rights, so no screen, bug or stolen session can grant an exemption.
-- * It can be at most 30 days ahead, so a forgotten exemption always runs out.
-- * Every exempt sign-in is audited as auth.signed_in with metadata.method = 'password_mfa_exempt'.
--
-- Switch it on (one account, 7 days):   update identity.users set mfa_exempt_until = now() + interval '7 days' where email = '…';
-- Switch it off (back to the rule):     update identity.users set mfa_exempt_until = null where email = '…';
-- Numbered 0077 to stay clear of 0066–0076 on open pull requests.

alter table identity.users add column if not exists mfa_exempt_until timestamptz;

create or replace function identity.guard_mfa_exempt() returns trigger
language plpgsql set search_path = pg_catalog, public, extensions as $$
begin
  if new.mfa_exempt_until is not distinct from (case when tg_op = 'UPDATE' then old.mfa_exempt_until end) then return new; end if;
  if current_user <> 'proveandlaunch_owner' then
    raise exception 'Only the database owner can exempt an account from two-step sign-in' using errcode = '42501';
  end if;
  if new.mfa_exempt_until > now() + interval '30 days' then
    raise exception 'A two-step exemption can be at most 30 days ahead' using errcode = '22023';
  end if;
  return new;
end $$;
drop trigger if exists users_guard_mfa_exempt on identity.users;
create trigger users_guard_mfa_exempt before insert or update of mfa_exempt_until on identity.users
  for each row execute function identity.guard_mfa_exempt();

-- Read by sign-in only when two-step would otherwise be asked for.
create or replace function identity.mfa_exempt(p_user_id uuid)
returns boolean language sql stable security definer set search_path = pg_catalog, public, extensions as $$
  select coalesce((select mfa_exempt_until > now() from identity.users where id = p_user_id), false)
$$;
revoke execute on function identity.mfa_exempt(uuid) from public;
grant execute on function identity.mfa_exempt(uuid) to proveandlaunch_app;
