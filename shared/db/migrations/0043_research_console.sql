-- Research screens: the engine registry (on/off, pinned versions) and research limits per plan, both run by the super
-- admin; the buyer profile on a playbook (for the sales Playbook panel); and failed research runs as console alerts.
-- Numbered 0040 to stay clear of the other research threads' migrations (0034 to 0039).

-- One row per research engine. Platform staff change it; the app reads `enabled` in a business transaction to refuse
-- runs on a paused engine (the key is never shown to a business).
create table research.engines (
  key text primary key check (key ~ '^[a-z0-9_]{1,40}$'),
  name text not null check (char_length(name) between 1 and 60),
  enabled boolean not null default true,
  pinned_version text check (char_length(pinned_version) <= 80),
  previous_version text check (char_length(previous_version) <= 80),
  disabled_reason text check (char_length(disabled_reason) <= 300),
  updated_by uuid references identity.users(id),
  updated_at timestamptz not null default now()
);
insert into research.engines(key, name, pinned_version) values
  ('mock', 'Mock engine (built in)', 'built-in'),
  ('tinytroupe', 'TinyTroupe', 'v0.7.0 a6244b3'),
  ('concordia', 'Concordia', 'v2.4.0 702998f'),
  ('mirofish', 'MiroFish engine', 'v0.1.2 985f89f'),
  ('agentsociety', 'AgentSociety 2', '2.12.0 e7186aa');

-- Research limits per plan. A plan without a row uses the defaults in products/prove/research/limits.ts.
-- Focus group size and discussion rounds per plan live in the shared research layer's settings (admin research settings,
-- planCaps); the console edits both together.
create table research.plan_limits (
  plan_key text primary key check (char_length(plan_key) between 1 and 40),
  max_experiments_month int not null check (max_experiments_month between 0 and 10000),
  max_ads_per_test int not null check (max_ads_per_test between 1 and 20),
  updated_by uuid references identity.users(id),
  updated_at timestamptz not null default now()
);

do $$
declare t text;
begin
  foreach t in array array['research.engines','research.plan_limits'] loop
    execute format('alter table %s enable row level security', t);
    execute format('alter table %s force row level security', t);
    -- Anyone signed in may read (a business transaction checks its own plan's limits and whether an engine is paused);
    -- only platform staff may change.
    execute format('create policy read_signed_in on %s for select using (app.has_context())', t);
    execute format('create policy platform_write on %s for all using (app.is_platform()) with check (app.is_platform())', t);
  end loop;
end $$;
grant select, insert, update on research.engines, research.plan_limits to proveandlaunch_app;

-- Who to target, on each playbook, for the sales Playbook panel. Industries, size, locations and job titles only.
alter table sales.playbooks add column buyer_profile jsonb not null default '{}'
  check (jsonb_typeof(buyer_profile) = 'object' and pg_column_size(buyer_profile) <= 8000);

-- Failed research runs alert the super admin.
alter table admin.security_alerts drop constraint if exists security_alerts_kind_check;
alter table admin.security_alerts add constraint security_alerts_kind_check
  check (kind in ('unusual_login','mass_export','failed_permission_check','key_leak','brute_force','privacy_deadline','email_delivery','research_failure'));
