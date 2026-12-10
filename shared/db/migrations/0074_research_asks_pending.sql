-- Closes the research part of S-012 (docs/findings.md), which 0073's S-010 change opened: a research role could insert
-- an over_budget_run approval already marked approved, in someone else's name, and the budget check would accept it.
-- guard_approval_update only checks decisions made by UPDATE, so for research roles the insert itself must be a plain,
-- undecided request, and the history they write is only "submitted" or "withdrawn".
-- (The same gap for marketing members is older than the extended roles and waits for the owner: S-012.)
--
-- Reverse: recreate submit_as_self as in 0073 and drop research_history_actions.

drop policy submit_as_self on marketing.approvals;
create policy submit_as_self on marketing.approvals as restrictive for insert
  with check ((select app.is_platform()) or (select app.current_role()) = 'system' or (submitted_by = (select app.current_user_id()) and (
    (select app.current_role()) in ('marketing_lead', 'marketing_member')
    or ((select app.is_research()) and kind = 'over_budget_run' and status = 'pending'
        and decided_by is null and decided_at is null and decision_note is null and edited_payload is null))));

create policy research_history_actions on marketing.approval_events as restrictive for insert
  with check (not (select app.is_research()) or action in ('submitted', 'withdrawn'));
