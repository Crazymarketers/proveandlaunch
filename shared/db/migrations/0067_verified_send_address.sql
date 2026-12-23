-- Security review 2026-12-07, M1. Numbered 0067, after 0066_rls_initplan_and_indexes.
--
-- The company email account (0064, platform/integrations/company-mail.ts) sends as each person's own sign-in address,
-- through one Google Workspace delegation or one Microsoft 365 approval that covers every mailbox in the company. An
-- owner can also make a login directly with any email typed in (0046 staff logins), and nobody proves that address
-- belongs to the person. So any owner, including a co-owner who isn't a Workspace or Microsoft 365 admin, could make a
-- login called ceo@their-company.com and send email as the CEO.
--
-- identity.users.email_verified records whether the person proved the address: true for sign-up, an accepted emailed
-- invitation and a password reset by email link (each needs the inbox); false for a login an owner or the super admin
-- typed in. The company account only sends for verified addresses. A typed-in login becomes verified when its owner
-- completes a password reset sent to that address.

alter table identity.users add column if not exists email_verified boolean not null default true;

-- Logins made directly since 0046 (audited as team.login_created) haven't proved their address, unless a reset by email
-- link has happened since.
update identity.users u set email_verified = false
where exists (select 1 from platform.audit_log a where a.action = 'team.login_created' and a.target_type = 'user' and a.target_id = u.id::text)
  and not exists (select 1 from platform.audit_log r where r.action = 'auth.password_reset' and r.target_id = u.id::text
    and r.at > (select max(a2.at) from platform.audit_log a2 where a2.action = 'team.login_created' and a2.target_id = u.id::text));

-- The app can mark an address unverified but never verified: only identity.reset_complete (a security-definer function,
-- after the person used the link sent to that address) or a new account made by sign-up or an accepted invitation can.
create or replace function identity.guard_email_verified() returns trigger
language plpgsql as $$
begin
  if new.email_verified and not old.email_verified and current_user = 'proveandlaunch_app' then
    raise exception 'email_verified can only be set by an emailed link' using errcode = '42501';
  end if;
  -- A changed address has to be proved again.
  if new.email is distinct from old.email and current_user = 'proveandlaunch_app' then new.email_verified := false; end if;
  return new;
end $$;
drop trigger if exists users_guard_email_verified on identity.users;
create trigger users_guard_email_verified before update on identity.users for each row execute function identity.guard_email_verified();

create or replace function identity.reset_complete(p_token_hash text, p_hash text)
 returns table(user_id uuid, tenant_id uuid, role text)
 language plpgsql security definer set search_path to 'pg_catalog', 'public', 'extensions'
as $function$
declare r identity.password_resets; usr identity.users;
begin
  select * into r from identity.password_resets where token_hash = p_token_hash for update;
  if not found or r.used_at is not null or r.expires_at <= now() then return; end if;
  -- The link went to the account's address, so using it proves the address (0067).
  update identity.users u set password_hash = p_hash, failed_attempts = 0, locked_until = null, email_verified = true
    where u.id = r.user_id and u.status = 'active' returning * into usr;
  if not found then return; end if;
  update identity.password_resets pr set used_at = now() where pr.user_id = r.user_id and pr.used_at is null;
  update identity.sessions set revoked_at = now() where identity.sessions.user_id = r.user_id and revoked_at is null;
  return query select usr.id, usr.tenant_id, usr.role;
end $function$;
