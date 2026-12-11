-- Closes the rest of S-012, and S-011 and S-013 (docs/findings.md, approved by the owner 2026-12-08).
-- All three were already stopped by the app; these rules keep them true in the database if app code slips.
--
-- S-012: anyone filing a marketing approval files a plain, undecided request. guard_approval_update only checks decisions
--   made by UPDATE, so before this a marketing member (or lead) could insert a request already marked approved in
--   someone else's name. Only the owner and the marketing lead write decisions into the history. A research role files
--   only under its own research reference, so it can't take the slot of another module's request.
-- S-011: only ProveAndLaunch invites an owner. An owner can't create, change or reuse an owner invitation.
-- S-013: spend is recorded in your own name, and a negative row (a refund) only returns credits already charged to that
--   experiment, so no one can lift the monthly budget cap by recording negative spend.
--
-- Reverse: recreate submit_as_self as in 0074, recreate research_history_actions as in 0074 and drop
-- decisions_in_history; recreate identity.guard_invitation_write as in 0036; drop spend_guard and its function.

-- ---------- S-012 ----------
drop policy submit_as_self on marketing.approvals;
create policy submit_as_self on marketing.approvals as restrictive for insert
  with check ((select app.is_platform()) or (select app.current_role()) = 'system' or (
    submitted_by = (select app.current_user_id())
    and status = 'pending' and decided_by is null and decided_at is null and decision_note is null and edited_payload is null
    and (
      (select app.current_role()) in ('marketing_lead', 'marketing_member')
      or ((select app.is_research()) and kind = 'over_budget_run'
          and (source_module is null or (source_module = 'research' and experiment_id is not null
                                          and starts_with(source_id, experiment_id::text || ':')))))));

drop policy research_history_actions on marketing.approval_events;
create policy decisions_in_history on marketing.approval_events as restrictive for insert
  with check ((select app.is_platform()) or (select app.current_role()) is null
              or (select app.current_role()) in ('system', 'owner', 'marketing_lead')
              or action in ('submitted', 'withdrawn'));

-- ---------- S-011 ----------
create or replace function identity.guard_invitation_write() returns trigger
language plpgsql set search_path = pg_catalog, public, extensions as $$
declare r text := app.current_role();
begin
  if app.is_platform() or r = 'system' or r is null then return new; end if;
  if r <> 'owner' then raise exception 'Only an owner can invite people' using errcode = '42501'; end if;
  if new.role = 'owner' or (tg_op = 'UPDATE' and old.role = 'owner') then
    raise exception 'Only ProveAndLaunch can invite an owner' using errcode = '42501';
  end if;
  return new;
end $$;

-- ---------- S-013 ----------
create or replace function marketing.guard_spend() returns trigger
language plpgsql set search_path = pg_catalog, public, extensions as $$
declare r text := app.current_role(); charged bigint;
begin
  if app.is_platform() or r = 'system' or r is null then return new; end if;
  if new.credits >= 0 then
    if new.actor_user_id is distinct from app.current_user_id() then
      raise exception 'Spend is recorded in your own name' using errcode = '42501';
    end if;
    return new;
  end if;
  -- A refund (a person cancelling their run returns its held credits) gives back only what that experiment was charged.
  if new.experiment_id is null then raise exception 'A refund belongs to an experiment' using errcode = '42501'; end if;
  perform pg_advisory_xact_lock(hashtextextended('marketing.spend:' || new.experiment_id::text, 0));
  select coalesce(sum(credits), 0) into charged from marketing.spend
    where tenant_id = new.tenant_id and experiment_id = new.experiment_id;
  if charged + new.credits < 0 then
    raise exception 'A refund can''t return more than was spent' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger spend_guard before insert on marketing.spend for each row execute function marketing.guard_spend();
