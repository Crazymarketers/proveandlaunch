-- Desired-outcome mode and persona chat for the research module.
-- A goal is a target set on one finished experiment. Each round tries up to three changes, one experiment each
-- (variants). Persona chats are follow-up questions to the personas of one finished experiment.
-- Every row belongs to one business (row-level security) and salespeople can't read or write any of it.

create table research.outcome_goals (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  experiment_id uuid not null,                     -- the finished experiment the goal starts from
  created_by uuid not null references identity.users(id),
  target jsonb not null,                           -- the checked target (outcome-target.ts TargetSchema)
  max_rounds int not null check (max_rounds between 1 and 10),
  status text not null default 'active' check (status in ('active','reached','flattened','limit','stopped')),
  best_variant_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  finished_at timestamptz,
  unique (tenant_id, id),
  foreign key (tenant_id, experiment_id) references research.experiments(tenant_id, id)
);
create index on research.outcome_goals(tenant_id, experiment_id);

-- One round of changes. 'proposed' waits for a yes (with the credit estimate the person saw); 'running' has its
-- experiments queued; 'complete' is measured. Round 0 is the starting experiment and is never paid for again.
create table research.outcome_rounds (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  goal_id uuid not null,
  round int not null check (round between 0 and 10),
  status text not null default 'proposed' check (status in ('proposed','running','complete','cancelled')),
  estimate_credits int not null default 0 check (estimate_credits >= 0),
  proposed_by uuid references identity.users(id),
  approved_by uuid references identity.users(id),
  approved_at timestamptz,
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  unique (goal_id, round),
  unique (tenant_id, id),
  foreign key (tenant_id, goal_id) references research.outcome_goals(tenant_id, id)
);

-- One change tried in one round, run as its own experiment. measured/progress come from the target measure.
create table research.outcome_variants (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  goal_id uuid not null,
  round_id uuid not null,
  lever text check (lever in ('message','offer','price','feature','audience','timing')),
  change text check (char_length(change) <= 300),
  proposal text check (char_length(proposal) <= 600),
  parent_variant_id uuid,                          -- the version this change was applied to
  included boolean not null default true,          -- unticked before the round was approved
  experiment_id uuid,
  measured numeric,
  progress numeric,
  met boolean,
  display text check (char_length(display) <= 200),
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, round_id) references research.outcome_rounds(tenant_id, id),
  foreign key (tenant_id, experiment_id) references research.experiments(tenant_id, id)
);
create index on research.outcome_variants(round_id);
create index on research.outcome_variants(tenant_id, experiment_id);

-- Follow-up questions to the personas of a finished experiment. Answered by the background job (the engine is never
-- called while a person waits); answers are checked before they are stored.
create table research.persona_chats (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  experiment_id uuid not null,
  asked_by uuid not null references identity.users(id),
  persona_ids text[],                              -- null means the whole group
  question text not null check (char_length(question) between 1 and 500),
  status text not null default 'pending' check (status in ('pending','answered','failed')),
  answers jsonb,
  credits int not null default 0 check (credits >= 0),
  created_at timestamptz not null default now(),
  answered_at timestamptz,
  unique (tenant_id, id),
  foreign key (tenant_id, experiment_id) references research.experiments(tenant_id, id)
);
create index on research.persona_chats(tenant_id, experiment_id, created_at);

-- The job queue answers persona chats too.
alter table research.jobs drop constraint if exists jobs_operation_check;
alter table research.jobs add constraint jobs_operation_check check (operation in ('prepare','start','poll','cancel','ask'));
alter table research.jobs add column chat_id uuid;

do $$
declare t text;
begin
  foreach t in array array['research.outcome_goals','research.outcome_rounds','research.outcome_variants','research.persona_chats'] loop
    execute format('alter table %s enable row level security', t);
    execute format('alter table %s force row level security', t);
    execute format('create policy tenant_isolation on %s using (app.is_platform() or tenant_id = app.current_tenant()) with check (app.is_platform() or tenant_id = app.current_tenant())', t);
    execute format('create policy no_sales on %s as restrictive for all using (not app.is_sales()) with check (not app.is_sales())', t);
  end loop;
end $$;

grant select, insert on research.outcome_goals, research.outcome_rounds, research.outcome_variants, research.persona_chats to proveandlaunch_app;
grant update (status, best_variant_id, updated_at, finished_at) on research.outcome_goals to proveandlaunch_app;
grant update (status, estimate_credits, approved_by, approved_at, finished_at) on research.outcome_rounds to proveandlaunch_app;
grant update (included, proposal, experiment_id, measured, progress, met, display) on research.outcome_variants to proveandlaunch_app;
grant update (status, answers, answered_at) on research.persona_chats to proveandlaunch_app;

-- A follow-up experiment remembers the one it came from (Run a follow-up, and each desired-outcome variant).
alter table research.experiments add column parent_id uuid;
alter table research.experiments add constraint experiments_parent_fk foreign key (tenant_id, parent_id) references research.experiments(tenant_id, id);
