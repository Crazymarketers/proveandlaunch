-- The day a deal was won or lost (five-product review, 23 Dec 2026).
--
-- "Won this month", the outcome ledger and return on spend dated a win by sales.leads.updated_at, which changes with
-- every note, value edit and hand-over: a deal won three months ago counted again this month as soon as anyone touched
-- it. closed_at is set once, when a lead moves to won or lost, and cleared when it is reopened.
--
-- A trigger keeps it, not the app, because five different paths close a lead (the pipeline, a paid invoice, an opt-out
-- by text, by email and by button) and a sixth would forget.
--
-- Old deals: the date of the last timeline entry that closed the lead (a "→ Won"/"→ Lost" stage change, a paid
-- invoice, an opt-out); where there is none, updated_at, which is the date the screens show today.
--
-- Numbered 0127: 0126 is the number delivery book. Needs a checked backup first, like every migration (shared rules 11).
-- Adds a nullable column (no rewrite) and one partial index; the backfill touches closed leads only.
-- Apply before the code that reads closed_at goes live, and undo only after that code is rolled back.
-- Undo: drop trigger set_lead_closed_at on sales.leads; drop function sales.set_lead_closed_at(); drop index
-- sales.leads_closed; alter table sales.leads drop column closed_at.

set local lock_timeout = '5s';

alter table sales.leads add column closed_at timestamptz;

-- sales.leads has forced row-level security: a role that can't bypass it would date nothing and report success.
do $$ begin
  if not exists (select 1 from pg_roles where rolname = current_user and (rolbypassrls or rolsuper)) then
    raise exception '0127: apply as proveandlaunch_owner (it must read every business''s closed deals to date them)';
  end if;
end $$;

-- tenant_id in the subquery lets it use the timeline's index, so the table is locked only briefly.
update sales.leads l set closed_at = coalesce(
  (select max(a.at) from sales.activities a where a.tenant_id = l.tenant_id and a.lead_id = l.id and (
    (l.stage = 'won' and (a.kind = 'stage' and a.notes like '%→ Won%' or a.kind = 'invoice' and a.notes like '%moved to Won%'))
    or (l.stage = 'lost' and (a.kind = 'stage' and a.notes like '%→ Lost%' or a.notes like 'Asked not to be contacted%')))),
  l.updated_at)
where l.stage in ('won', 'lost');

create function sales.set_lead_closed_at() returns trigger language plpgsql set search_path = '' as $$
begin
  if new.stage not in ('won', 'lost') then
    new.closed_at := null;
  elsif tg_op = 'INSERT' then
    -- An imported or sample lead may arrive already closed, with its own dates.
    new.closed_at := coalesce(new.closed_at, new.updated_at, now());
  elsif old.stage is distinct from new.stage then
    new.closed_at := now();
  end if;
  return new;
end $$;

create trigger set_lead_closed_at before insert or update of stage on sales.leads
  for each row execute function sales.set_lead_closed_at();

-- "Won since" is read on both dashboards; closed leads only, so the index stays small.
create index leads_closed on sales.leads(tenant_id, stage, closed_at) where closed_at is not null;
