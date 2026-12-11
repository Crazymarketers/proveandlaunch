-- Who should be in the room, and what is happening locally (2026-12-11 follow-up to the grounded personas design).
--
-- panel_plan: the focus group mix planned from the business use case. A group name a person typed is a suggestion: it is
-- kept, and the roles the brief says are missing are added (who decides and pays, who uses it, who can block it, who is
-- most likely to say no), each with the reason it is in the room. Shown above the focus group.
-- local_context: recent local news in the business's country (titles, short snippets, dates, links; no people) and the
-- money-mood themes it keeps coming back to. Used to write personas and shown above the focus group.
-- Both are business content on the experiment row: read under the experiment's own RLS and support gate.
alter table research.experiments
  add column panel_plan jsonb check (panel_plan is null or jsonb_typeof(panel_plan) = 'object'),
  add column local_context jsonb check (local_context is null or jsonb_typeof(local_context) = 'object');
grant update (panel_plan, local_context) on research.experiments to proveandlaunch_app;

-- The preparation log gains two steps: reading local news, and planning who is in the room.
alter table research.prepare_log drop constraint prepare_log_step_check;
alter table research.prepare_log add constraint prepare_log_step_check check (step in ('start','evidence','understand','listen','local','plan','personas','ready'));
