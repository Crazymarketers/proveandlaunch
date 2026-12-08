-- Extended roles (docs/decisions/0001-extended-roles.md).
-- Platform staff: super_admin, specialist (no business). Business roles: owner, a co-admin per department,
-- research, marketing, sales_manager, sales_rep, front_desk. The old cmo and sales roles are renamed.
--
-- Reverse (only if no one holds a role that has no old equivalent):
--   update identity.users set role = 'cmo' where role = 'co_admin_marketing'; update identity.users set role = 'sales' where role = 'sales_rep';
--   (same for identity.invitations), then restore the 0002 check constraints.

alter table identity.users drop constraint users_role_check;
alter table identity.users drop constraint users_tenant_matches_role;
alter table identity.invitations drop constraint invitations_role_check;

update identity.users set role = 'co_admin_marketing' where role = 'cmo';
update identity.users set role = 'sales_rep' where role = 'sales';
update identity.invitations set role = 'co_admin_marketing' where role = 'cmo';
update identity.invitations set role = 'sales_rep' where role = 'sales';

alter table identity.users add constraint users_role_check check (role in (
  'super_admin', 'specialist',
  'owner', 'co_admin_research', 'co_admin_marketing', 'co_admin_sales',
  'research', 'marketing', 'sales_manager', 'sales_rep', 'front_desk'));
alter table identity.users add constraint users_tenant_matches_role
  check ((role in ('super_admin', 'specialist')) = (tenant_id is null));
alter table identity.invitations add constraint invitations_role_check check (role in (
  'owner', 'co_admin_research', 'co_admin_marketing', 'co_admin_sales',
  'research', 'marketing', 'sales_manager', 'sales_rep', 'front_desk'));

-- Audit rows keep the role the person had at the time; old rows say cmo or sales, which the app labels as before.

-- Sign-up can invite a first teammate; that invite is now a sales rep. Same function as 0010 otherwise.
create or replace function identity.signup_complete(p_token_hash text, p_business text, p_slug text, p_industry text, p_team_size text,
  p_plan_key text, p_plan_id uuid, p_seats int, p_invite_email text, p_invite_token_hash text)
returns table (status text, tenant_id uuid, user_id uuid, invitation_id uuid)
language plpgsql volatile security definer set search_path = pg_catalog, public, extensions as $$
declare s identity.signups; t uuid; u uuid; i uuid;
begin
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
  insert into identity.tenants(name, slug, industry, team_size, plan_key, plan_id, seats)
    values (trim(p_business), p_slug, p_industry, p_team_size, p_plan_key, p_plan_id, p_seats) returning id into t;
  insert into identity.users(tenant_id, email, name, role, password_hash, status)
    values (t, s.email, s.name, 'owner', s.password_hash, 'active') returning id into u;
  if p_invite_email is not null then
    insert into identity.invitations(tenant_id, email, role, token_hash, invited_by, expires_at)
      values (t, lower(trim(p_invite_email))::citext, 'sales_rep', p_invite_token_hash, u, now() + interval '7 days') returning id into i;
  end if;
  update identity.signups set completed_at = now(), password_hash = '!' where id = s.id;
  return query select 'ok'::text, t, u, i;
end $$;
