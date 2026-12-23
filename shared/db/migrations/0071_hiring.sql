-- Hiring pack, first part (docs/hiring-pack-design.md, docs/agents-docs-gap-list.md section C): role templates with
-- versions, the candidate record, applications with the rules engine's answer, credential checks with proof, a
-- timeline, and voluntary self-identification for fairness checks. Numbered 0071, after Stage 2's 0069_agents_core and two-step sign-in's 0070.
--
-- Rules kept by the database as well as the app:
--  * Tenant isolation: every table has tenant_id, RLS enabled and forced, policies written with (select app.x()).
--  * Support gate: platform staff read these tables only during a support session the owner approved; never write.
--  * Owners only for now (the Run workspace is owner-only until the company-user roles arrive), plus the system for
--    scheduled work; never sales or marketing.
--  * An approved template version can't be edited, only retired. A version is approved by a named person.
--  * Nobody is rejected without a person: a rejection needs the deciding user (the person in this transaction) and a reason.
--  * The timeline is append-only.
--  * Self-identification: the app has no rights on the table. It writes through hiring.record_self_id() and counts per
--    group through hiring.fairness_rows(); it can never read a person's answer (groups under 5 are hidden in fairness.ts).
--  * Credential sources (NPI registry, OIG and SAM.gov exclusion lists) are added to the console's partner list.

create schema if not exists hiring;
grant usage on schema hiring to proveandlaunch_app;

-- ---------- Role templates ----------
create table hiring.templates (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  name text not null check (char_length(name) between 1 and 80),
  seed_key text check (seed_key is null or seed_key ~ '^[a-z_]{1,40}$'),
  created_by uuid not null references identity.users(id),
  created_at timestamptz not null default now(),
  archived_at timestamptz
);
create index on hiring.templates(tenant_id, created_at desc);

create table hiring.template_versions (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  template_id uuid not null references hiring.templates(id),
  version int not null check (version > 0),
  spec jsonb not null check (jsonb_typeof(spec) = 'object' and pg_column_size(spec) < 65536),
  status text not null default 'draft' check (status in ('draft', 'approved', 'retired')),
  created_by uuid not null references identity.users(id),
  created_at timestamptz not null default now(),
  approved_by uuid references identity.users(id),
  approved_at timestamptz,
  check (status = 'draft' or (approved_by is not null and approved_at is not null)),
  unique (template_id, version)
);
create index on hiring.template_versions(tenant_id, template_id, version desc);

-- Approved or retired versions are frozen: only draft -> approved -> retired, and the rules never change after approval.
create or replace function hiring.guard_version() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  if new.tenant_id <> old.tenant_id or new.template_id <> old.template_id or new.version <> old.version then
    raise exception 'A template version can''t be moved';
  end if;
  if old.status <> 'draft' and new.spec is distinct from old.spec then
    raise exception 'An approved template version can''t be edited. Make a new version instead.';
  end if;
  if not ((old.status = new.status) or (old.status = 'draft' and new.status = 'approved') or (old.status = 'approved' and new.status = 'retired')) then
    raise exception 'A template version goes draft, then approved, then retired';
  end if;
  if old.status <> 'draft' and (new.approved_by is distinct from old.approved_by or new.approved_at is distinct from old.approved_at) then
    raise exception 'Who approved a version can''t be changed';
  end if;
  if old.status = 'draft' and new.status = 'approved' and new.approved_by is distinct from (select app.current_user_id()) and not (select app.is_platform()) then
    raise exception 'A version is approved by the person approving it';
  end if;
  return new;
end $$;
create trigger guard_version before update on hiring.template_versions for each row execute function hiring.guard_version();

-- ---------- Candidates and applications ----------
create table hiring.candidates (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  full_name text not null check (char_length(full_name) between 1 and 120),
  email text check (email is null or (char_length(email) <= 254 and email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$')),
  phone text check (phone is null or phone ~ '^\+[1-9][0-9]{6,14}$'),
  npi text check (npi is null or npi ~ '^[0-9]{10}$'),
  state text check (state is null or state ~ '^[A-Z]{2}$'),
  source text not null check (source in ('ats', 'careers_page', 'email', 'referral', 'manual', 'sourcer')),
  created_by uuid references identity.users(id),
  created_at timestamptz not null default now(),
  erased_at timestamptz,
  check (erased_at is null or (email is null and phone is null and npi is null))
);
create index on hiring.candidates(tenant_id, created_at desc);

create table hiring.applications (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  candidate_id uuid not null references hiring.candidates(id),
  template_version_id uuid not null references hiring.template_versions(id),
  stage text not null default 'new' check (stage in ('new', 'incomplete', 'review', 'borderline', 'recommend_reject', 'advanced', 'rejected', 'withdrawn')),
  answers jsonb not null default '{}' check (jsonb_typeof(answers) = 'object' and pg_column_size(answers) < 32768),
  scores jsonb not null default '{}' check (jsonb_typeof(scores) = 'object' and pg_column_size(scores) < 8192),
  evaluation jsonb check (evaluation is null or pg_column_size(evaluation) < 32768),
  score numeric(5,1) check (score is null or score between 0 and 100),
  decided_by uuid references identity.users(id),
  decided_at timestamptz,
  decision_reason text check (decision_reason is null or char_length(decision_reason) <= 1000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- Nobody is rejected without a person and a reason.
  check (stage <> 'rejected' or (decided_by is not null and decided_at is not null and char_length(coalesce(decision_reason, '')) >= 10)),
  check (stage <> 'advanced' or (decided_by is not null and decided_at is not null))
);
create index on hiring.applications(tenant_id, stage, updated_at desc);
create index on hiring.applications(tenant_id, candidate_id);

-- A decision is made by the person in this transaction, and a decided application isn't decided again.
create or replace function hiring.guard_application() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  if new.tenant_id <> old.tenant_id or new.candidate_id <> old.candidate_id or new.template_version_id <> old.template_version_id then
    raise exception 'An application can''t be moved';
  end if;
  if old.stage in ('advanced', 'rejected', 'withdrawn') and new.stage <> old.stage then
    raise exception 'This candidate has already been decided';
  end if;
  if new.stage in ('advanced', 'rejected') and new.stage <> old.stage and not (select app.is_platform())
     and new.decided_by is distinct from (select app.current_user_id()) then
    raise exception 'A decision is recorded under the person making it';
  end if;
  new.updated_at := now();
  return new;
end $$;
create trigger guard_application before update on hiring.applications for each row execute function hiring.guard_application();

-- ---------- Credential checks ----------
create table hiring.credential_checks (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  candidate_id uuid not null references hiring.candidates(id),
  kind text not null check (kind in ('nursing_license', 'clinician_npi', 'dental_license', 'contractor_license', 'certification', 'exclusion')),
  status text not null check (status in ('verified', 'clear', 'expired', 'not_found', 'excluded', 'possible_match', 'demo', 'error')),
  state text check (state is null or state ~ '^[A-Z]{2}$'),
  expires_on date,
  source_label text not null check (char_length(source_label) <= 80),
  proof jsonb not null default '{}' check (jsonb_typeof(proof) = 'object' and pg_column_size(proof) < 16384),
  checked_by uuid references identity.users(id),
  checked_at timestamptz not null default now()
);
create index on hiring.credential_checks(tenant_id, candidate_id, checked_at desc);

-- ---------- Timeline (append-only) ----------
create table hiring.timeline (
  id bigserial primary key,
  tenant_id uuid not null references identity.tenants(id),
  candidate_id uuid not null references hiring.candidates(id),
  application_id uuid references hiring.applications(id),
  kind text not null check (kind ~ '^[a-z_]{1,40}$'),
  detail jsonb not null default '{}' check (jsonb_typeof(detail) = 'object' and pg_column_size(detail) < 8192),
  actor_user_id uuid references identity.users(id),
  at timestamptz not null default now()
);
create index on hiring.timeline(tenant_id, candidate_id, at desc);

-- ---------- Voluntary self-identification (write-only for the app) ----------
create table hiring.self_id (
  application_id uuid primary key references hiring.applications(id),
  tenant_id uuid not null references identity.tenants(id),
  group_label text not null check (char_length(group_label) between 1 and 60),
  recorded_at timestamptz not null default now()
);

-- ---------- Row-level security ----------
do $$
declare t text;
begin
  foreach t in array array['templates', 'template_versions', 'candidates', 'applications', 'credential_checks', 'timeline', 'self_id'] loop
    execute format('alter table hiring.%I enable row level security', t);
    execute format('alter table hiring.%I force row level security', t);
    execute format($p$create policy tenant_isolation on hiring.%I
      using ((select app.is_platform()) or tenant_id = (select app.current_tenant()))
      with check ((select app.is_platform()) or tenant_id = (select app.current_tenant()))$p$, t);
    -- Owners (and the system, for scheduled work and the candidate's own forms) only for now: never sales or marketing.
    execute format($p$create policy owners_only on hiring.%I as restrictive for all
      using ((select app.is_platform()) or (select app.current_role()) in ('owner', 'system'))
      with check ((select app.is_platform()) or (select app.current_role()) in ('owner', 'system'))$p$, t);
    -- Candidates' details are business content: platform staff read them only during a support session the owner
    -- approved, and never write them (support access, migrations 0053 and 0061).
    execute format($p$create policy support_gate on hiring.%I as restrictive for all to public
      using (not (select app.is_staff()) or app.support_open(tenant_id)) with check (not (select app.is_staff()))$p$, t);
  end loop;
end $$;

grant select, insert, update on hiring.templates, hiring.template_versions, hiring.candidates, hiring.applications to proveandlaunch_app;
grant select, insert on hiring.credential_checks, hiring.timeline to proveandlaunch_app;
grant delete on hiring.credential_checks to proveandlaunch_app;  -- erasing a candidate removes their checks (names in the proof)
grant usage on sequence hiring.timeline_id_seq to proveandlaunch_app;
-- No direct grant on self_id at all: written only through hiring.record_self_id(), counted only through hiring.fairness_rows().

-- Records a candidate's answer once per application, for the current business. Runs as the definer because the app has
-- no rights on self_id. A second answer for the same application is ignored (the first one stands).
create or replace function hiring.record_self_id(p_application uuid, p_group text) returns boolean
language plpgsql volatile security definer set search_path = pg_catalog, public as $$
declare v_tenant uuid := (select app.current_tenant());
begin
  if v_tenant is null or (select app.current_role()) not in ('owner', 'system') then raise exception 'record_self_id needs a business context'; end if;
  if p_group is null or char_length(p_group) not between 1 and 60 then raise exception 'record_self_id: bad group'; end if;
  if not exists (select 1 from hiring.applications where id = p_application and tenant_id = v_tenant) then return false; end if;
  insert into hiring.self_id(application_id, tenant_id, group_label) values (p_application, v_tenant, p_group) on conflict (application_id) do nothing;
  return true;
end $$;

-- Erasure deletes self-identification with the candidate. Runs as the definer because the app can't read self_id.
create or replace function hiring.erase_self_id(p_candidate uuid) returns void
language sql volatile security definer set search_path = pg_catalog, public as $$
  delete from hiring.self_id s using hiring.applications a
  where s.application_id = a.id and a.candidate_id = p_candidate
    and a.tenant_id = (select app.current_tenant()) and (select app.current_role()) = 'owner'
$$;

-- The only read of self-identification: one anonymous row per application in a template, (group, passed) for a stage.
-- screen: passed = the rules sent it to a person to advance (review). advance: passed = a person advanced it.
create or replace function hiring.fairness_rows(p_template uuid, p_stage text, p_from timestamptz, p_to timestamptz)
returns table(group_label text, passed boolean)
language sql stable security definer set search_path = pg_catalog, public as $$
  select s.group_label,
         case p_stage when 'screen' then a.stage in ('review', 'advanced') or (a.stage = 'rejected' and a.evaluation->>'outcome' = 'review')
                      else a.stage = 'advanced' end
  from hiring.applications a
  join hiring.template_versions v on v.id = a.template_version_id
  left join hiring.self_id s on s.application_id = a.id
  where a.tenant_id = (select app.current_tenant()) and (select app.current_role()) = 'owner'
    and v.template_id = p_template and a.created_at >= p_from and a.created_at < p_to
    and p_stage in ('screen', 'advance')
    and (p_stage = 'screen' and a.stage not in ('new', 'incomplete', 'withdrawn')
         or p_stage = 'advance' and a.stage in ('advanced', 'rejected'))
$$;
revoke all on function hiring.fairness_rows(uuid, text, timestamptz, timestamptz), hiring.erase_self_id(uuid), hiring.record_self_id(uuid, text) from public;
grant execute on function hiring.fairness_rows(uuid, text, timestamptz, timestamptz), hiring.erase_self_id(uuid), hiring.record_self_id(uuid, text) to proveandlaunch_app;

-- ---------- Credential sources on the console ----------
alter table integrations.providers drop constraint providers_category_check;
alter table integrations.providers add constraint providers_category_check
  check (category in ('signals','contacts','verification','voice','ai','payments','ads','research','outreach','calendar','email','assistant','credentials'));
-- NPI registry and the OIG list are free public data with no key ("Self-hosted": nothing to paste). SAM.gov needs a free
-- api.data.gov key, pasted on the console. Each adapter stays off until its flag is "live" (platform/integrations/catalog.ts).
insert into integrations.providers(key, display_name, category, status, pillar, business_label, key_type, used_for, backup, sort)
values
  ('NPIRegistry', 'NPI Registry (CMS NPPES)', 'credentials', 'connected', 'Hiring', 'Provider registry', 'Self-hosted', 'Clinician identity, licence numbers and states. Free public data, no key', 'None', 90),
  ('OIGExclusions', 'OIG exclusion list (LEIE)', 'credentials', 'connected', 'Hiring', 'Health exclusion list', 'Self-hosted', 'People and businesses barred from federal health programs. Free monthly file, no key', 'SAMExclusions', 91),
  ('SAMExclusions', 'SAM.gov exclusions', 'credentials', 'disconnected', 'Hiring', 'Federal exclusion list', 'Platform key', 'Federal debarments and exclusions. Free api.data.gov key', 'OIGExclusions', 92)
on conflict (key) do nothing;
