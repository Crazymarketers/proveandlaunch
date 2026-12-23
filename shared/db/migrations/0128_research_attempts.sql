-- Which try a research job belongs to (security review of the Prove pull request, 23 Dec 2026).
--
-- A stopped or failed experiment can be prepared or run again. Its background jobs only looked at the experiment's
-- status, so a job left over from the first try could act on the second: hand it a focus group, fail it and give its fee
-- back, or (the stop job, which read the engine's run id from the experiment) find the id already cleared and leave the
-- first run going on the engine, paid for by the platform.
--
-- experiments.attempt goes up each time an experiment is prepared or run; a job remembers the one it was made for and
-- does nothing once that has moved on. A stop job carries the engine and run it must stop. prepare_fee_try is what the
-- current try was charged, so exactly that comes back if it doesn't finish, whatever the fee is by then.
--
-- Jobs made before this migration have no run_attempt and behave as before.
-- Adds columns with constant defaults only (no table rewrite, nothing dropped). Needs a checked backup first, like every
-- migration (shared rules 11). Apply before the code that uses them goes live, and undo only after it is rolled back.
-- Undo: alter table research.experiments drop column attempt, drop column prepare_fee_try;
-- alter table research.jobs drop column run_attempt, drop column engine_key, drop column engine_ref.

set local lock_timeout = '5s';

alter table research.experiments
  add column attempt int not null default 0,
  add column prepare_fee_try int not null default 0 check (prepare_fee_try >= 0);
alter table research.jobs
  add column run_attempt int,
  add column engine_key text,
  add column engine_ref text;

-- The app may only change named columns of an experiment (0033, 0037). A job's three are set once, when it is made.
grant update (attempt, prepare_fee_try) on research.experiments to proveandlaunch_app;
