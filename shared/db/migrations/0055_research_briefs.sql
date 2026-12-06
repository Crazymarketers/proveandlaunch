-- The smart brief (design: docs/superpowers/specs/2026-12-05-multimodal-research-design.md, section 2.6).
--
-- research.briefs        what the business told us (typed or spoken), its website and audience, its files, the
--                        suggestions the media service's `brief` scenario made (each with its sources) and what a person
--                        kept or changed. Every research model's form is filled from it.
-- research.brief_turns   the conversation: a question we asked and the business's answer, typed or spoken. A spoken
--                        answer waits for the media service's `transcribe` scenario; its recording is deleted once read.
--
-- Tenant tables: tenant_id, forced row-level security, no salespeople. The text is the business's own words: never
-- copied into the audit log or events.

create table research.briefs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  created_by uuid not null references identity.users(id),
  description text not null check (char_length(description) between 1 and 6000),
  url text check (char_length(url) <= 300),
  audience text check (char_length(audience) <= 1000),
  media uuid[] not null default '{}' check (cardinality(media) <= 5),
  -- draft → suggesting (media service) → ready, or failed (try again).
  status text not null default 'draft' check (status in ('draft','suggesting','ready','failed')),
  engine_run_id uuid,
  attempts int not null default 0 check (attempts between 0 and 20),
  next_check_at timestamptz not null default now(),
  summary text not null default '' check (char_length(summary) <= 600),
  suggestions jsonb not null default '{}'::jsonb check (octet_length(suggestions::text) <= 60000),
  sources jsonb not null default '[]'::jsonb check (octet_length(sources::text) <= 4000),
  next_questions jsonb not null default '[]'::jsonb check (octet_length(next_questions::text) <= 4000),
  site jsonb not null default '{}'::jsonb check (octet_length(site::text) <= 2000),
  -- What a person kept or changed: field → {value, by, at}. Suggestions never overwrite it.
  accepted jsonb not null default '{}'::jsonb check (octet_length(accepted::text) <= 60000),
  tokens int not null default 0 check (tokens >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  suggested_at timestamptz,
  unique (tenant_id, id)
);
create index on research.briefs(tenant_id, created_at desc);
create index on research.briefs(next_check_at) where status = 'suggesting';

create table research.brief_turns (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  brief_id uuid not null,
  n int not null check (n between 0 and 19),
  question text not null check (char_length(question) between 1 and 300),
  answer text check (char_length(answer) <= 2000),
  spoken boolean not null default false,
  -- The recording (research.media_assets) while it waits to be read; cleared when it is deleted.
  asset_id uuid,
  status text not null default 'ready' check (status in ('pending','ready','refused')),
  refusal text check (char_length(refusal) <= 300),
  engine_run_id uuid,
  attempts int not null default 0 check (attempts between 0 and 20),
  next_check_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  check (status <> 'ready' or answer is not null),
  check (spoken or asset_id is null),
  unique (brief_id, n),
  foreign key (tenant_id, brief_id) references research.briefs(tenant_id, id) on delete cascade
);
create index on research.brief_turns(tenant_id, brief_id);
create index on research.brief_turns(next_check_at) where status = 'pending';

do $$
declare t text;
begin
  foreach t in array array['research.briefs','research.brief_turns'] loop
    execute format('alter table %s enable row level security', t);
    execute format('alter table %s force row level security', t);
    execute format('create policy tenant_isolation on %s using (app.is_platform() or tenant_id = app.current_tenant()) with check (app.is_platform() or tenant_id = app.current_tenant())', t);
    execute format('create policy no_sales on %s as restrictive for all using (not app.is_sales()) with check (not app.is_sales())', t);
  end loop;
end $$;

grant select, insert, delete on research.briefs to proveandlaunch_app;
grant update (description, url, audience, media, status, engine_run_id, attempts, next_check_at, summary, suggestions, sources, next_questions,
  site, accepted, tokens, updated_at, suggested_at) on research.briefs to proveandlaunch_app;
grant select, insert on research.brief_turns to proveandlaunch_app;
grant update (answer, asset_id, status, refusal, engine_run_id, attempts, next_check_at) on research.brief_turns to proveandlaunch_app;
