-- Live activity while a focus group is built (2026-12-10).
--
-- Preparing an experiment (gathering evidence, writing the simulated people, proposing the focus group) writes one line
-- per step here, so the screen can show the work as it happens instead of a still page. Lines are written by the app in
-- the business's own words: never a provider, engine or source name, and never a raw error. Each new preparation clears
-- the experiment's old lines.
--
-- No foreign key to research.experiments on purpose: lines are written from their own short transactions while the
-- preparing transaction holds the experiment row FOR UPDATE, and a foreign key check would wait on that lock forever.
-- Experiments are never deleted by the app; the lines are only read through an experiment the business can see.

create table research.prepare_log (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references identity.tenants(id),
  experiment_id uuid not null,
  at timestamptz not null default clock_timestamp(),
  step text not null check (step in ('start','evidence','understand','personas','ready')),
  text text not null check (char_length(text) between 1 and 200),
  done int check (done >= 0),
  total int check (total >= 0)
);
create index on research.prepare_log(tenant_id, experiment_id, id);

alter table research.prepare_log enable row level security;
alter table research.prepare_log force row level security;
create policy tenant_isolation on research.prepare_log
  using (app.is_platform() or tenant_id = app.current_tenant())
  with check (app.is_platform() or tenant_id = app.current_tenant());
create policy no_sales on research.prepare_log as restrictive for all
  using (not app.is_sales()) with check (not app.is_sales());
-- Staff read it only during an open support session, like the rest of a business's research.
create policy support_gate on research.prepare_log as restrictive for all to public
  using (not app.is_staff() or app.support_open(tenant_id)) with check (not app.is_staff());

grant select, insert, delete on research.prepare_log to proveandlaunch_app;

-- What we understood about the business (step 2 of the 2026-12-10 design): what is sold and what it replaces, who uses
-- it and who pays, what starts a search, how risky switching is, the price level, the jobs people are getting done, and
-- the market and country. Written while preparing, shown above the focus group so mistakes are caught before approval,
-- and used to write every persona. Business content: read under the same RLS and support gate as the experiment.
alter table research.experiments add column use_case jsonb check (use_case is null or jsonb_typeof(use_case) = 'object');
grant update (use_case) on research.experiments to proveandlaunch_app;
