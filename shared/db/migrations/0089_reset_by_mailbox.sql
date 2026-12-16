-- Password reset finds the account by its mailbox (finding S-202, 2026-12-15; owner approved 2026-12-16).
--
-- Since 0088, signing up with name+x@gmail.com when name@gmail.com has an account emails "you already have an account,
-- sign in or reset your password". Reset matched only the exact address, so asking with the address they had just typed
-- quietly sent nothing: a dead end. Now reset tries the exact address first, then the same mailbox
-- (identity.canonical_email, 0088). The link is always sent to the address on the account, never to the one typed,
-- so it reaches only the inbox that already owns the account. Nothing else changes: unknown addresses still get no
-- email and the same answer, the per-account hourly limit still applies, super admins still can't reset this way.
-- If two old accounts share one mailbox (allowed before 0088) and neither is an exact match, nothing is sent rather
-- than guess which account was meant.
--
-- Numbered 0089: 0088 is the last on main (open PR 99 holds 0085 and 0086). Replaces one function, same signature.
-- Undo: re-run the identity.reset_request body from 0010_business.sql.

create or replace function identity.reset_request(p_email text, p_token_hash text, p_minutes int, p_max_per_hour int)
returns table (user_id uuid, name text, email text)
language plpgsql volatile security definer set search_path = pg_catalog, public, extensions as $$
declare usr identity.users; n int;
begin
  select * into usr from identity.users where identity.users.email = lower(trim(p_email))::citext
    and identity.users.status = 'active' and identity.users.role <> 'super_admin';
  if not found then
    select count(*) into n from identity.users u where u.email_canonical = identity.canonical_email(p_email)
      and u.status = 'active' and u.role <> 'super_admin';
    if n <> 1 then return; end if;
    select * into usr from identity.users u where u.email_canonical = identity.canonical_email(p_email)
      and u.status = 'active' and u.role <> 'super_admin';
  end if;
  if (select count(*) from identity.password_resets r where r.user_id = usr.id and r.created_at > now() - interval '1 hour') >= p_max_per_hour then return; end if;
  insert into identity.password_resets(user_id, token_hash, expires_at) values (usr.id, p_token_hash, now() + make_interval(mins => p_minutes));
  return query select usr.id, usr.name, usr.email::text;
end $$;
