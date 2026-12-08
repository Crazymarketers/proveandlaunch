-- Extended business roles (docs/decisions/0001-extended-roles.md). Numbered 0072, after the open branches' 0066-0071.
-- Policy calls are wrapped as "(select app.x())" so they run once per query (the 0066 speed rule). Adds, inside a business:
--   co_admin_sales     heads sales: every seller's work, the team (read only), invoices
--   sales_manager      every seller's work, invoices
--   co_admin_research  heads research: research, approvals of research rounds, the team (read only)
--   research           research workspace, no approvals
--   front_desk         front desk (agents' hand-offs, task 17); sees neither department's data until then
-- Existing roles keep their names: owner, marketing_lead (the marketing co-admin), marketing_member, sales (a rep).
-- The specialist platform role waits for its console (task 17), so app.is_platform() stays super-admin only.
--
-- The database keeps departments apart with deny-lists (no_sales / no_marketing restrictive policies), so each new role
-- is placed on a side here; a role on no side would see everything in its business by default.
--
-- Reverse (only while nobody holds a new role):
--   drop the constraints below and re-add them from 0036; restore app.is_sales() / app.is_marketing() from 0031 / 0036;
--   recreate the nine sales_own_* policies below with app.is_sales(); drop app.is_sales_rep() and app.is_seller();
--   restore identity.guard_user_insert from 0046, sales.outcome_summary from 0036 and the payments policies from 0047.

-- ---------- Roles ----------
alter table identity.users drop constraint users_role_check;
alter table identity.users add constraint users_role_check check (role in (
  'super_admin','owner','co_admin_sales','co_admin_research','marketing_lead','marketing_member','research','sales_manager','sales','front_desk'));
alter table identity.invitations drop constraint invitations_role_check;
alter table identity.invitations add constraint invitations_role_check check (role in (
  'owner','co_admin_sales','co_admin_research','marketing_lead','marketing_member','research','sales_manager','sales','front_desk'));

-- ---------- Department sides ----------
-- Sales side: kept out of research, marketing, ads and learning by every no_sales policy.
create or replace function app.is_sales() returns boolean
language sql stable as $$ select coalesce(app.ctx()->>'r' in ('sales','sales_manager','co_admin_sales','front_desk'), false) $$;
-- Research and marketing side: kept out of individual sales work by every no_marketing policy.
create or replace function app.is_marketing() returns boolean
language sql stable as $$ select coalesce(app.ctx()->>'r' in ('marketing_lead','marketing_member','research','co_admin_research','front_desk'), false) $$;
-- A rep: sees only their own selling work. Managers and the sales co-admin see the team's.
create or replace function app.is_sales_rep() returns boolean
language sql stable as $$ select coalesce(app.ctx()->>'r' = 'sales', false) $$;
grant execute on function app.is_sales_rep() to proveandlaunch_app;
-- Anyone who sells and may invoice.
create or replace function app.is_seller() returns boolean
language sql stable as $$ select coalesce(app.ctx()->>'r' in ('sales','sales_manager','co_admin_sales'), false) $$;
grant execute on function app.is_seller() to proveandlaunch_app;

-- ---------- Team work: a rep sees their own, managers see the team's ----------
-- Personal items (phone login, notifications, inbox "done" marks, personal autopilot settings) keep app.is_sales(),
-- so they stay personal for everyone on the sales side.
drop policy sales_own_leads on sales.leads;
create policy sales_own_leads on sales.leads as restrictive for all
  using (not (select app.is_sales_rep()) or owner_id = (select app.current_user_id()))
  with check (not (select app.is_sales_rep()) or owner_id = (select app.current_user_id()));
drop policy sales_own_activities on sales.activities;
create policy sales_own_activities on sales.activities as restrictive for all
  using (not (select app.is_sales_rep()) or lead_id in (select id from sales.leads))
  with check (not (select app.is_sales_rep()) or lead_id in (select id from sales.leads));
drop policy sales_own_suggestions on ai.suggestions;
create policy sales_own_suggestions on ai.suggestions as restrictive for all
  using (not (select app.is_sales_rep()) or lead_id in (select id from sales.leads))
  with check (not (select app.is_sales_rep()) or lead_id in (select id from sales.leads));
drop policy sales_own_meetings on sales.meetings;
create policy sales_own_meetings on sales.meetings as restrictive for all
  using (not (select app.is_sales_rep()) or owner_id = (select app.current_user_id()))
  with check (not (select app.is_sales_rep()) or owner_id = (select app.current_user_id()));
drop policy sales_own_calls on integrations.calls;
create policy sales_own_calls on integrations.calls as restrictive for all
  using (not (select app.is_sales_rep()) or user_id = (select app.current_user_id()))
  with check (not (select app.is_sales_rep()) or user_id = (select app.current_user_id()));
drop policy sales_own_recordings on integrations.call_recordings;
create policy sales_own_recordings on integrations.call_recordings as restrictive for all
  using (not (select app.is_sales_rep()) or call_id in (select id from integrations.calls))
  with check (not (select app.is_sales_rep()) or call_id in (select id from integrations.calls));
drop policy sales_own_texts on integrations.texts;
create policy sales_own_texts on integrations.texts as restrictive for all
  using (not (select app.is_sales_rep()) or user_id = (select app.current_user_id()))
  with check (not (select app.is_sales_rep()) or user_id = (select app.current_user_id()));
drop policy sales_own_dials on integrations.ringcentral_dials;
create policy sales_own_dials on integrations.ringcentral_dials as restrictive for all
  using (not (select app.is_sales_rep()) or user_id = (select app.current_user_id()))
  with check (not (select app.is_sales_rep()) or user_id = (select app.current_user_id()));
drop policy sales_own_auto_followups on ai.auto_followups;
create policy sales_own_auto_followups on ai.auto_followups as restrictive for all
  using (not (select app.is_sales_rep()) or lead_id in (select id from sales.leads))
  with check (not (select app.is_sales_rep()) or lead_id in (select id from sales.leads));

-- ---------- Who creates logins ----------
-- An owner creates logins for every business role except owner. Role changes stay owner-only (guard_role_change, 0036).
create or replace function identity.guard_user_insert() returns trigger
language plpgsql set search_path = pg_catalog, public, extensions as $$
declare r text := app.current_role();
begin
  if app.is_platform() or r = 'system' or r is null then return new; end if;
  if r = 'owner' then
    if new.role in ('co_admin_sales','co_admin_research','marketing_lead','marketing_member','research','sales_manager','sales','front_desk') then return new; end if;
    raise exception 'Only ProveAndLaunch can create owners or platform staff' using errcode = '42501';
  end if;
  raise exception 'Only an owner can create logins' using errcode = '42501';
end $$;

-- ---------- Aggregated sales outcomes for the research side ----------
create or replace function sales.outcome_summary(p_from timestamptz, p_to timestamptz)
returns table (outcome text, n int)
language sql stable security definer set search_path = pg_catalog, public, extensions as $$
  select a.outcome, count(*)::int
  from sales.activities a
  where a.tenant_id = app.current_tenant()
    and app.current_role() in ('owner','marketing_lead','marketing_member','co_admin_research','research')
    and a.outcome is not null and a.at >= p_from and a.at < p_to
  group by a.outcome
$$;

-- ---------- Invoicing: every seller, not only reps ----------
drop policy team_link on payments.products;
create policy team_link on payments.products for update
  using (tenant_id = (select app.current_tenant()) and (select app.is_seller()))
  with check (tenant_id = (select app.current_tenant()) and (select app.is_seller()));
create or replace function payments.guard_product_update() returns trigger
language plpgsql set search_path = pg_catalog, public, extensions as $$
begin
  if app.is_seller() and (new.name, new.description, new.unit_amount_cents, new.currency, new.active, new.tenant_id, new.created_by)
      is distinct from (old.name, old.description, old.unit_amount_cents, old.currency, old.active, old.tenant_id, old.created_by) then
    raise exception 'Only the owner can change products' using errcode = '42501';
  end if;
  return new;
end $$;
drop policy team_write on payments.customers;
create policy team_write on payments.customers for insert
  with check ((select app.is_platform()) or (tenant_id = (select app.current_tenant()) and ((select app.current_role()) in ('owner','system') or (select app.is_seller()))));
drop policy invoice_insert on payments.invoices;
create policy invoice_insert on payments.invoices for insert
  with check ((select app.is_platform()) or (tenant_id = (select app.current_tenant()) and ((select app.current_role()) in ('owner','system')
    or ((select app.is_seller()) and created_by = (select app.current_user_id())))));
drop policy invoice_update on payments.invoices;
create policy invoice_update on payments.invoices for update
  using ((select app.is_platform()) or (tenant_id = (select app.current_tenant()) and ((select app.current_role()) in ('owner','system')
    or ((select app.is_seller()) and created_by = (select app.current_user_id())))))
  with check ((select app.is_platform()) or (tenant_id = (select app.current_tenant()) and ((select app.current_role()) in ('owner','system')
    or ((select app.is_seller()) and created_by = (select app.current_user_id())))));
