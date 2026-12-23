-- The owner's monthly AI cap (AI layer map R4, part 3; owner's choice 2026-12-14: "Owner sets it, no cap by default").
--
-- billing.accounts.ai_monthly_cap: the most credits the business's AI drafts (the sales assistant and Autopilot: price-book
-- ops "ai" and "ai_summary") may use in one calendar month. Null means no cap, the default, so nothing changes for a
-- business until its owner sets one. Checked on the server before every paid AI draft (platform/billing/ai-cap.ts); set
-- only by the owner (billing.manage), audited. The column sits on billing.accounts, whose RLS already keeps each
-- business to its own row.
--
-- Numbered 0087: 0084 is the last on main and open PR 99 holds 0085 and 0086. Additive only: safe to apply before the
-- code ships.
-- Undo: drop trigger guard_ai_cap on billing.accounts; drop function billing.guard_ai_cap();
--       alter table billing.accounts drop column ai_monthly_cap;

alter table billing.accounts add column ai_monthly_cap int
  check (ai_monthly_cap is null or ai_monthly_cap between 1 and 10000000);

-- Only the owner changes it, enforced in the database too (S-122), like sales.guard_lead_owner (0073): the app checks
-- billing.manage, and this stops any other role in the business from changing it with a query of its own.
create or replace function billing.guard_ai_cap() returns trigger
language plpgsql set search_path = pg_catalog, public, extensions as $$
declare r text := app.current_role();
begin
  if tg_op = 'UPDATE' and new.ai_monthly_cap is not distinct from old.ai_monthly_cap then return new; end if;
  if tg_op = 'INSERT' and new.ai_monthly_cap is null then return new; end if;
  if app.is_platform() or r is null or r in ('owner', 'system') then return new; end if;
  raise exception 'Only the owner can change the monthly AI limit' using errcode = '42501';
end $$;
create trigger guard_ai_cap before insert or update of ai_monthly_cap on billing.accounts
  for each row execute function billing.guard_ai_cap();
