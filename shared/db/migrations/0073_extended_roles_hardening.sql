-- Extended roles, hardening from the security review of 0072 (docs/findings.md S-006, S-007, S-008; owner approved
-- 2026-12-08). The database, not only the app, keeps each new role to its own side:
--
-- S-006 Research roles share the research workspace with marketing but are not marketing. They never touch ads, and in
--       the approvals inbox they only see and send their own over-budget run requests (which research files when a run
--       goes over the monthly budget). Deciding stays with the owner and marketing lead (guard_approval_update).
-- S-007 Only the owner (or the system and ProveAndLaunch) moves a lead to another person. 0072 let sales managers and
--       the sales co-admin see the team's leads; seeing is not reassigning.
-- S-008 Prospects (sales.contacts, sales.companies) are sales data: research roles and front desk don't read them.
--
-- Reverse: drop the policies and the trigger below, recreate submit_as_self as in 0036 (marketing roles only), then
-- drop app.is_research().

create or replace function app.is_research() returns boolean
language sql stable set search_path = pg_catalog, public, extensions as $$
  select coalesce(app.current_role() in ('research', 'co_admin_research'), false)
$$;
grant execute on function app.is_research() to proveandlaunch_app;

-- S-006: ads are marketing work.
create policy no_research on ads.campaign_drafts as restrictive for all
  using (not (select app.is_research())) with check (not (select app.is_research()));
create policy no_research on ads.launches as restrictive for all
  using (not (select app.is_research())) with check (not (select app.is_research()));
create policy no_research on ads.results as restrictive for all
  using (not (select app.is_research())) with check (not (select app.is_research()));
create policy no_research on ads.receipts as restrictive for all
  using (not (select app.is_research())) with check (not (select app.is_research()));

-- S-006: in approvals, research roles see and send only their own over-budget run requests, and their history.
create policy research_own_budget_asks on marketing.approvals as restrictive for all
  using (not (select app.is_research()) or (kind = 'over_budget_run' and submitted_by = (select app.current_user_id())))
  with check (not (select app.is_research()) or (kind = 'over_budget_run' and submitted_by = (select app.current_user_id())));
create policy research_own_budget_asks on marketing.approval_events as restrictive for all
  using (not (select app.is_research()) or exists (
    select 1 from marketing.approvals a where a.id = approval_id and a.kind = 'over_budget_run' and a.submitted_by = (select app.current_user_id())))
  with check (not (select app.is_research()) or exists (
    select 1 from marketing.approvals a where a.id = approval_id and a.kind = 'over_budget_run' and a.submitted_by = (select app.current_user_id())));

-- Found while testing S-006: research files an over_budget_run approval when a research role's run goes over the
-- budget, but submit_as_self only let marketing roles submit, so that run failed with a server error. Research roles may
-- now submit that one kind, in their own name; everything else is unchanged.
drop policy submit_as_self on marketing.approvals;
create policy submit_as_self on marketing.approvals as restrictive for insert
  with check ((select app.is_platform()) or (select app.current_role()) = 'system' or (submitted_by = (select app.current_user_id()) and (
    (select app.current_role()) in ('marketing_lead', 'marketing_member') or ((select app.is_research()) and kind = 'over_budget_run'))));

-- S-007: moving a lead to someone else is the owner's.
create or replace function sales.guard_lead_owner() returns trigger
language plpgsql set search_path = pg_catalog, public, extensions as $$
declare r text := app.current_role();
begin
  if new.owner_id is not distinct from old.owner_id then return new; end if;
  if app.is_platform() or r is null or r in ('owner', 'system') then return new; end if;
  raise exception 'Only the owner can move a lead to someone else' using errcode = '42501';
end $$;
create trigger guard_lead_owner before update of owner_id on sales.leads
  for each row execute function sales.guard_lead_owner();

-- S-008: prospects are sales data.
create policy sales_side_only on sales.contacts as restrictive for all
  using (not (select app.is_research()) and (select app.current_role()) is distinct from 'front_desk')
  with check (not (select app.is_research()) and (select app.current_role()) is distinct from 'front_desk');
create policy sales_side_only on sales.companies as restrictive for all
  using (not (select app.is_research()) and (select app.current_role()) is distinct from 'front_desk')
  with check (not (select app.is_research()) and (select app.current_role()) is distinct from 'front_desk');
