-- Run (agents) Stage 2: the agents module core (products/run/agents, docs/agents-gap-map.md section 6).
--
-- What a business's hired agents are, how far each action may go alone (autonomy), the tasks the department head plans,
-- the hand-offs to a person (Approvals or the specialist queue), an evidence log nobody can edit, tenant memory with
-- pgvector, consent records for texts and calls, and the durable job queue that moves agent work along.
--
-- Rules every table here follows:
--   * tenant_id + row-level security forced, policies written with (select app.x()) (tests/db/rls-initplan.test.ts);
--   * restrictive run_roles: only the owner and the system doing scheduled work read or write agent data. Sales and
--     marketing never see it (patient and customer conversations), even if app code slipped. Stage 4 adds the company
--     staff and specialist roles here;
--   * restrictive support_gate: platform staff read it only during a support session the owner approved, never write it;
--   * the evidence log is append-only, enforced by grants AND a trigger that also stops the table owner.
--
-- pgvector must be enabled before this runs. Locally `npm run db:up` does it (shared/db/bootstrap.ts). On Supabase:
-- Database → Extensions → vector (schema "extensions"), or as the postgres user: create extension vector with schema extensions;
-- Numbered 0069, after 0068_products_and_branding (PR 69).

do $$ begin
  if not exists (select 1 from pg_extension where extname = 'vector') then
    raise exception 'Enable the vector extension first (Supabase: Database → Extensions → vector, schema extensions)';
  end if;
end $$;

create schema if not exists agents;
grant usage on schema agents to proveandlaunch_app;

-- ---------- Platform tables (no business owns them) ----------

-- The agent's first name per industry ("Lawrence" for the dental front desk). Screens always add "AI agent" next to it.
-- Only the super admin changes these; a hired agent copies the name when it is hired.
create table agents.names (
  industry text primary key check (length(industry) between 1 and 60),
  first_name text not null check (first_name ~ '^[A-Z][a-z]{1,19}$'),
  updated_at timestamptz not null default now(),
  updated_by uuid
);
insert into agents.names(industry, first_name) values
  ('Dental', 'Lawrence'), ('Home services', 'Mason'), ('Property management', 'Olivia'), ('E-commerce', 'Ava'),
  ('Legal', 'Grace'), ('Medical', 'Nora'), ('General business', 'Sam');

-- Which outside model and vendor providers have a signed BAA, and which models we host ourselves in the US. Health and
-- legal data only ever go to a row here with baa_signed or hosting = 'self_hosted_us' (products/run/agents/policy.ts).
-- Provider keys are platform-only (merge rule 4): businesses never read this table.
create table agents.provider_compliance (
  key text primary key check (key ~ '^[a-z0-9_]{1,40}$'),
  kind text not null check (kind in ('model','vendor')),
  hosting text not null check (hosting in ('outside','self_hosted_us')),
  baa_signed boolean not null default false,
  baa_signed_at date,
  note text check (char_length(note) <= 300),
  updated_at timestamptz not null default now(),
  updated_by uuid,
  check (baa_signed = (baa_signed_at is not null))
);

alter table agents.names enable row level security;
alter table agents.names force row level security;
create policy anyone_reads on agents.names for select using ((select app.has_context()));
create policy platform_writes on agents.names for insert with check ((select app.is_platform()));
create policy platform_updates on agents.names for update using ((select app.is_platform())) with check ((select app.is_platform()));
grant select, insert, update on agents.names to proveandlaunch_app;

alter table agents.provider_compliance enable row level security;
alter table agents.provider_compliance force row level security;
create policy platform_or_system_reads on agents.provider_compliance for select
  using ((select app.is_platform()) or (select app.current_role()) = 'system');
create policy platform_writes on agents.provider_compliance for insert with check ((select app.is_platform()));
create policy platform_updates on agents.provider_compliance for update using ((select app.is_platform())) with check ((select app.is_platform()));
grant select, insert, update on agents.provider_compliance to proveandlaunch_app;

-- ---------- Business tables ----------

-- One row per business: unattended sending (off until the owner turns it on: decision 2026-12-06, a person approves
-- every send) and the company-wide pause.
create table agents.settings (
  tenant_id uuid primary key references identity.tenants(id) on delete cascade,
  unattended_sends boolean not null default false,
  paused boolean not null default false,
  paused_at timestamptz,
  paused_by uuid,
  updated_at timestamptz not null default now(),
  updated_by uuid,
  check (paused = (paused_at is not null))
);

-- A hired agent: its name, industry, the result it works for, the skill versions it uses, its limits and status.
create table agents.hired (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id) on delete cascade,
  display_name text not null check (display_name ~ '^[A-Z][a-z]{1,19}$'),
  industry text not null check (length(industry) between 1 and 60),
  result text not null check (length(result) between 1 and 200),
  skills jsonb not null check (jsonb_typeof(skills) = 'array' and jsonb_array_length(skills) between 1 and 30),
  limits jsonb not null check (jsonb_typeof(limits) = 'object'),
  status text not null default 'active' check (status in ('active','paused','retired')),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, id)
);
create index on agents.hired(tenant_id, created_at);

-- How far each action may go alone (0 Observe … 4 Coordinate). The ceiling comes from the action's class: money, legal,
-- clinical and hiring never go above Recommend (1), checked here as well as in code. `sends` marks actions that send to
-- a person; the trigger below keeps those at Draft or lower while the business's unattended sending is off.
create table agents.autonomy (
  tenant_id uuid not null references identity.tenants(id) on delete cascade,
  agent_id uuid not null,
  action text not null check (action ~ '^[a-z][a-z0-9_]{1,39}\.[a-z][a-z0-9_]{1,39}$'),
  action_class text not null check (action_class in ('read','report','message','booking','record_update','money','legal','clinical','hiring')),
  sends boolean not null,
  ceiling smallint not null check (ceiling between 0 and 4),
  level smallint not null check (level between 0 and 4),
  clean_approvals int not null default 0 check (clean_approvals >= 0),
  suggested_level smallint check (suggested_level between 1 and 4),
  stepped_down_at timestamptz,
  step_down_reason text check (char_length(step_down_reason) <= 300),
  updated_at timestamptz not null default now(),
  updated_by uuid,
  primary key (tenant_id, agent_id, action),
  foreign key (tenant_id, agent_id) references agents.hired(tenant_id, id) on delete cascade,
  check (level <= ceiling),
  check (suggested_level is null or (suggested_level > level and suggested_level <= ceiling)),
  check (action_class not in ('money','legal','clinical','hiring') or ceiling <= 1)
);

-- One run of the department head (a planning cycle). `state` is the orchestrator's checkpoint between job steps.
create table agents.runs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id) on delete cascade,
  agent_id uuid not null,
  trigger text not null check (trigger ~ '^[a-z][a-z0-9_]{1,39}$'),
  status text not null default 'queued' check (status in ('queued','running','done','failed')),
  planner text check (planner ~ '^[a-z0-9_]{1,40}$'),   -- which planner answered; platform only
  state jsonb not null default '{}',
  error text check (char_length(error) <= 300),
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  unique (tenant_id, id),
  foreign key (tenant_id, agent_id) references agents.hired(tenant_id, id) on delete cascade
);

-- A task: one action of one skill version for one agent. `target` holds only what policy needs (number or email,
-- country); `status` always ends somewhere a person can see (see products/run/agents/orchestrator.ts).
create table agents.tasks (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id) on delete cascade,
  agent_id uuid not null,
  run_id uuid,
  trigger_kind text not null check (trigger_kind in ('plan','event','person')),
  skill text not null check (skill ~ '^[a-z][a-z0-9_]{1,39}$'),
  skill_version text not null check (skill_version ~ '^\d+\.\d+\.\d+$'),
  action text not null check (action ~ '^[a-z][a-z0-9_]{1,39}$'),
  input jsonb not null default '{}' check (octet_length(input::text) <= 8000),
  target jsonb check (target is null or octet_length(target::text) <= 500),
  -- Privacy fingerprints of the target (platform/privacy hashSubject), so a deletion request finds and clears it.
  target_hashes text[] not null default '{}',
  inbound boolean not null default false,
  amount_cents bigint check (amount_cents between 0 and 100000000),
  discount_pct numeric(5,2) check (discount_pct between 0 and 100),
  data_classes text[] not null default '{}' check (data_classes <@ array['public','internal','personal','financial','health','legal']),
  confidence numeric(4,3) not null check (confidence between 0 and 1),
  status text not null default 'planned' check (status in ('planned','running','done','done_by_person','observed','awaiting_approval',
    'handed_off','waiting_connection','deferred','declined','failed','undone')),
  level smallint check (level between 0 and 4),
  mode text check (mode in ('observe','recommend','draft','act','coordinate')),
  result jsonb check (result is null or octet_length(result::text) <= 8000),
  undo_token text check (char_length(undo_token) <= 200),
  approved_by uuid,                -- the person who approved it (a draft or recommendation); null when it acted alone
  approved_at timestamptz,
  acted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, agent_id) references agents.hired(tenant_id, id) on delete cascade,
  foreign key (tenant_id, run_id) references agents.runs(tenant_id, id) on delete cascade
);
create index on agents.tasks(tenant_id, created_at desc);
create index on agents.tasks(tenant_id, status) where status in ('planned','running','deferred','awaiting_approval','handed_off','waiting_connection');

-- Work for a person: Approvals (the owner, later company staff) or the specialist queue (exceptions). A task that needs
-- a person always gets one of these, or waits on one (a missing connection is asked about once per tool).
create table agents.handoffs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id) on delete cascade,
  agent_id uuid not null,
  task_id uuid,
  queue text not null check (queue in ('approvals','specialist')),
  reason text not null check (reason in ('recommend','draft','low_confidence','high_risk','policy_block','no_connection','tool_error','outside_limits')),
  tool text check (tool ~ '^[a-z][a-z0-9_.]{1,60}$'),
  summary text not null check (length(summary) between 1 and 500),
  status text not null default 'pending' check (status in ('pending','approved','edited_approved','declined','resolved')),
  decided_by uuid,
  decided_at timestamptz,
  note text check (char_length(note) <= 1000),
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  check ((status = 'pending') = (decided_at is null)),
  foreign key (tenant_id, agent_id) references agents.hired(tenant_id, id) on delete cascade,
  foreign key (tenant_id, task_id) references agents.tasks(tenant_id, id) on delete cascade
);
create unique index handoffs_one_pending_per_task on agents.handoffs(task_id) where status = 'pending' and task_id is not null;
create unique index handoffs_one_missing_connection on agents.handoffs(tenant_id, agent_id, tool) where status = 'pending' and reason = 'no_connection';
create index on agents.handoffs(tenant_id, created_at desc) where status = 'pending';

-- The evidence log: every step records what was recommended, the evidence, the policy result, who approved, the tool
-- call (a digest of its input, never the input itself) and the result. Append-only.
create table agents.evidence (
  id bigserial primary key,
  tenant_id uuid not null references identity.tenants(id) on delete cascade,
  agent_id uuid not null,
  task_id uuid,
  handoff_id uuid,
  kind text not null check (kind in ('observed','proposed','blocked','deferred','handed_off','decided','acted','failed','undone','incident','autonomy','paused','resumed')),
  action text check (action ~ '^[a-z][a-z0-9_]{1,39}\.[a-z][a-z0-9_]{1,39}$'),
  level smallint check (level between 0 and 4),
  mode text check (mode in ('observe','recommend','draft','act','coordinate')),
  confidence numeric(4,3) check (confidence between 0 and 1),
  recommendation jsonb check (recommendation is null or octet_length(recommendation::text) <= 4000),
  evidence jsonb check (evidence is null or octet_length(evidence::text) <= 4000),
  policy jsonb check (policy is null or octet_length(policy::text) <= 4000),
  approver_id uuid,
  tool text check (tool ~ '^[a-z][a-z0-9_.]{1,60}$'),
  tool_input_digest text check (tool_input_digest ~ '^[0-9a-f]{64}$'),
  result jsonb check (result is null or octet_length(result::text) <= 4000),
  created_at timestamptz not null default now(),
  foreign key (tenant_id, agent_id) references agents.hired(tenant_id, id) on delete cascade
);
create index on agents.evidence(task_id, id);
create index on agents.evidence(tenant_id, id desc);

create or replace function agents.evidence_append_only() returns trigger
language plpgsql set search_path = pg_catalog, public as $$
begin
  -- Only a business being deleted for good (the cascade from identity.tenants, which runs inside its own trigger) may
  -- remove evidence. Nobody, not even the table owner, edits a row.
  if tg_op = 'DELETE' and pg_trigger_depth() > 1 then return old; end if;
  raise exception 'agents.evidence is append-only' using errcode = '42501';
end $$;
create trigger evidence_append_only before update or delete on agents.evidence
  for each row execute function agents.evidence_append_only();

-- Tenant memory. Every record is tagged with business, source, time, confidence, sensitivity and when it must go. The
-- embedding is 1024 numbers (bge-m3 and similar models we can host ourselves in the US, so health data never needs an
-- outside embedder); it is optional, so memory works by text until an embedder is wired.
create table agents.memory (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id) on delete cascade,
  agent_id uuid,
  kind text not null check (kind in ('working','business','evidence')),
  content text not null check (length(content) between 1 and 4000),
  embedding vector(1024),
  source text not null check (length(source) between 1 and 100),
  observed_at timestamptz not null default now(),
  confidence numeric(4,3) not null check (confidence between 0 and 1),
  sensitivity text not null check (sensitivity in ('public','internal','personal','financial','health','legal')),
  retain_until timestamptz not null,
  created_at timestamptz not null default now(),
  foreign key (tenant_id, agent_id) references agents.hired(tenant_id, id) on delete cascade
);
create index on agents.memory(tenant_id, kind, observed_at desc);
create index on agents.memory(retain_until);
create index memory_embedding on agents.memory using hnsw (embedding vector_cosine_ops);

-- Express consent to texts or calls (TCPA), per person and channel. Only a fingerprint of the number or email is kept
-- (platform/privacy hashSubject), never the number itself.
create table agents.consents (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id) on delete cascade,
  subject_hash text not null check (subject_hash ~ '^[0-9a-f]{64}$'),
  channel text not null check (channel in ('phone','sms','whatsapp','email')),
  source text not null check (length(source) between 1 and 200),
  granted_at timestamptz not null default now(),
  revoked_at timestamptz,
  unique (tenant_id, subject_hash, channel)
);

-- The durable queue: plan a run, or execute a task. Claimed one at a time with skip locked by the scheduled job; a
-- job that keeps failing hands its task to the specialist instead of disappearing.
create table agents.jobs (
  id bigserial primary key,
  tenant_id uuid not null references identity.tenants(id) on delete cascade,
  agent_id uuid not null,
  run_id uuid,
  task_id uuid,
  operation text not null check (operation in ('plan','execute')),
  status text not null default 'queued' check (status in ('queued','running','done','failed')),
  attempts int not null default 0,
  max_attempts int not null default 5 check (max_attempts between 1 and 10),
  run_after timestamptz not null default now(),
  last_error text check (char_length(last_error) <= 300),
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  check ((operation = 'plan' and run_id is not null and task_id is null) or (operation = 'execute' and task_id is not null)),
  foreign key (tenant_id, agent_id) references agents.hired(tenant_id, id) on delete cascade,
  foreign key (tenant_id, task_id) references agents.tasks(tenant_id, id) on delete cascade,
  foreign key (tenant_id, run_id) references agents.runs(tenant_id, id) on delete cascade
);
create index on agents.jobs(run_after) where status = 'queued';
create index on agents.jobs(task_id);

-- Row-level security on every business table.
do $$
declare t text;
begin
  foreach t in array array['agents.settings','agents.hired','agents.autonomy','agents.runs','agents.tasks','agents.handoffs',
                           'agents.evidence','agents.memory','agents.consents','agents.jobs'] loop
    execute format('alter table %s enable row level security', t);
    execute format('alter table %s force row level security', t);
    execute format('create policy tenant_isolation on %s using ((select app.is_platform()) or tenant_id = (select app.current_tenant())) '
                   'with check ((select app.is_platform()) or tenant_id = (select app.current_tenant()))', t);
    execute format('create policy run_roles on %s as restrictive for all to public '
                   'using ((select app.is_platform()) or (select app.current_role()) in (''owner'',''system'')) '
                   'with check ((select app.is_platform()) or (select app.current_role()) in (''owner'',''system''))', t);
    execute format('create policy support_gate on %s as restrictive for all to public '
                   'using (not (select app.is_staff()) or app.support_open(tenant_id)) with check (not (select app.is_staff()))', t);
  end loop;
end $$;

-- Sends stay at Draft or lower while the business hasn't turned unattended sending on. The ceiling, class and sends
-- flag come from the skills registry when the agent is hired; only the platform changes them afterwards.
create or replace function agents.guard_autonomy() returns trigger
language plpgsql set search_path = pg_catalog, public as $$
begin
  if tg_op = 'UPDATE' and not app.is_platform() and (new.ceiling is distinct from old.ceiling or new.sends is distinct from old.sends
     or new.action_class is distinct from old.action_class or new.tenant_id is distinct from old.tenant_id or new.agent_id is distinct from old.agent_id) then
    raise exception 'Only the platform can change what an action is' using errcode = '42501';
  end if;
  if new.sends and new.level > 2 and not coalesce((select s.unattended_sends from agents.settings s where s.tenant_id = new.tenant_id), false) then
    raise exception 'A person approves every message until unattended sending is turned on' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger guard_autonomy before insert or update on agents.autonomy for each row execute function agents.guard_autonomy();

-- Deletion on request (Integration Rulebook 2), called by platform/privacy in a platform transaction: forgets the person's
-- consent records and clears them from every task's target and input, in every business. Evidence keeps no personal
-- data (tool inputs are stored as a digest only). Memory is free text with its own retention (see products/run/agents/README.md).
create or replace function agents.erase_subjects(p_hashes text[]) returns table (o_tenant uuid, o_tasks int, o_consents int)
language plpgsql security definer set search_path = pg_catalog, public as $$
begin
  if not app.is_platform() then raise exception 'Only the platform erases people' using errcode = '42501'; end if;
  return query
    with c as (delete from agents.consents where subject_hash = any(p_hashes) returning tenant_id),
         t as (update agents.tasks set target = null, input = '{}'::jsonb, target_hashes = '{}', result = null, updated_at = now()
               where target_hashes && p_hashes returning tenant_id),
         ids as (select tenant_id from c union select tenant_id from t)
    select i.tenant_id, (select count(*)::int from t where t.tenant_id = i.tenant_id), (select count(*)::int from c where c.tenant_id = i.tenant_id) from ids i;
end $$;
revoke all on function agents.erase_subjects(text[]) from public;
grant execute on function agents.erase_subjects(text[]) to proveandlaunch_app;

grant select, insert, update on agents.settings, agents.hired, agents.autonomy, agents.runs, agents.tasks, agents.handoffs, agents.consents, agents.jobs to proveandlaunch_app;
grant select, insert on agents.evidence to proveandlaunch_app;
grant select, insert, delete on agents.memory to proveandlaunch_app;
grant usage on sequence agents.evidence_id_seq, agents.jobs_id_seq to proveandlaunch_app;
