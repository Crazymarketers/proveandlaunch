-- 0123: two writes the app's code makes that the database refused (QA of 21 December 2026, F-034 and F-035).
--
-- 1. marketing.budgets: an owner who empties the monthly research budget means "no limit". The code deleted the row, but
--    the app role has no delete right here, so every such save ended in an error page. The row now stays, with a null
--    limit, so it still says who cleared it and when, and nobody gains a right to delete.
-- 2. learning.changes: when a run refreshes personas, the Learning area notes which persona set used what sales heard.
--    The app role could insert and read these rows but never update them, so that event failed on every delivery. It may
--    now set that one column and nothing else; row-level security (own business, never sales) is unchanged.
--
-- Undo: revoke update (persona_set) on learning.changes from proveandlaunch_app;
--       delete from marketing.budgets where monthly_credits is null;
--       alter table marketing.budgets alter column monthly_credits set not null;

alter table marketing.budgets alter column monthly_credits drop not null;
comment on column marketing.budgets.monthly_credits is 'Research credits a month; null = the owner removed the limit.';

grant update (persona_set) on learning.changes to proveandlaunch_app;
