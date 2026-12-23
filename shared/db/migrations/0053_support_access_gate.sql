-- Support access, enforced by the database (QA review 2026-12-05, H2).
--
-- Before this, `app.is_platform()` let any signed-in platform staff member read every business's rows. The rule
-- "no access to a business's content without that owner's consent" lived only in application code.
--
-- From here on:
--  * Platform staff (a person, not the system user that runs scheduled work) can read a business's CONTENT tables
--    only while a support session for that business is open and not expired. Staff never write content at all.
--  * Background work keeps full access. It runs as the system user, never on behalf of a person.
--  * Operational tables the console needs (businesses, plans, credits, billing, partners, audit log, queues, anonymised
--    accuracy) are unchanged.
--  * Only that business's owner can approve or refuse a request, through admin.decide_support_access(). Nobody in a
--    business can create, open or change a request any other way. Approval expires if the session isn't opened in time.

-- The system user that runs scheduled work (shared/db/tenant.ts SYSTEM_USER_ID).
create or replace function app.is_staff() returns boolean
language sql stable set search_path = pg_catalog, public as $$
  select app.is_platform() and coalesce(app.current_user_id() <> '00000000-0000-0000-0000-000000000000'::uuid, false)
$$;

-- True while a support session for this business is open and inside its time limit.
create or replace function app.support_open(t uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, public as $$
  select exists (select 1 from admin.support_access a where a.tenant_id = t and a.status = 'open' and a.expires_at > now())
$$;
revoke all on function app.support_open(uuid) from public;
grant execute on function app.support_open(uuid) to proveandlaunch_app;

-- Content tables: what a business's people wrote, found or were told. Staff read them only during an open session.
do $$
declare t text;
begin
  foreach t in array array[
    'research.evidence', 'research.experiments', 'research.focus_group_members', 'research.focus_groups',
    'research.outcome_goals', 'research.outcome_rounds', 'research.outcome_variants', 'research.persona_chats',
    'research.personas', 'research.predictions', 'research.transcripts', 'research.validations', 'research.ad_assets',
    'research.grounding',
    'learning.signals', 'learning.manual_signals', 'learning.phrases', 'learning.ad_campaigns', 'learning.ad_results',
    'sales.activities', 'sales.contacts', 'sales.leads', 'sales.list_members', 'sales.lists', 'sales.meetings',
    'sales.playbooks', 'sales.saved_searches', 'sales.saved_search_matches', 'sales.notifications',
    'ai.suggestions',
    'integrations.call_recordings', 'integrations.texts', 'integrations.mailbox_messages',
    'marketing.approvals', 'marketing.approval_events',
    'ads.campaign_drafts',
    'payments.customers', 'payments.invoices'
  ] loop
    if to_regclass(t) is null then continue; end if;
    execute format('drop policy if exists support_gate on %s', t);
    execute format(
      'create policy support_gate on %s as restrictive for all to public '
      'using (not app.is_staff() or app.support_open(tenant_id)) with check (not app.is_staff())', t);
  end loop;
end $$;

-- The console still shows which engine and pinned version ran each experiment, its progress and its credits, for
-- engine accuracy, queue and margin, plus the run metadata (engine, model, tokens, cost). Never the brief, inputs or results.
create or replace function research.console_runs(ids uuid[] default null)
returns table (id uuid, tenant_id uuid, model_type text, engine_key text, engine_commit text, status text, percent int,
               started_at timestamptz, finished_at timestamptz, estimate jsonb, credits_held int, credits_charged int,
               prepare_fee int, created_at timestamptz, run_metadata jsonb)
language sql stable security definer set search_path = pg_catalog, public as $$
  select e.id, e.tenant_id, e.model_type, e.engine_key, e.result->'runMetadata'->>'engineCommit', e.status, e.percent,
         e.started_at, e.finished_at, e.estimate, e.credits_held, e.credits_charged, e.prepare_fee, e.created_at,
         e.result->'runMetadata'
  from research.experiments e
  where app.is_platform() and (ids is null or e.id = any(ids))
$$;
revoke all on function research.console_runs(uuid[]) from public;
grant execute on function research.console_runs(uuid[]) to proveandlaunch_app;

-- People in a business can see their own requests but never write them directly.
create policy platform_inserts on admin.support_access as restrictive for insert to public with check (app.is_platform());
create policy platform_updates on admin.support_access as restrictive for update to public using (app.is_platform()) with check (app.is_platform());
create policy platform_deletes on admin.support_access as restrictive for delete to public using (app.is_platform());

-- An approval that isn't opened within this window lapses.
alter table admin.support_access add column if not exists decided_at timestamptz;
alter table admin.support_access add column if not exists approval_expires_at timestamptz;
alter table admin.support_access drop constraint if exists support_access_status_check;
alter table admin.support_access add constraint support_access_status_check
  check (status in ('waiting', 'approved', 'open', 'ended', 'cancelled', 'refused'));

-- The owner's yes or no. The caller (platform/admin support.ts) writes the audit entry in the same transaction.
create or replace function admin.decide_support_access(request uuid, approve boolean)
returns table (outcome text, reason text)
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  a admin.support_access;
  me uuid := app.current_user_id();
begin
  if app.current_role() is distinct from 'owner' or app.current_tenant() is null or me is null then
    raise exception 'Only the owner can decide support access' using errcode = '42501';
  end if;
  select * into a from admin.support_access s where s.id = request and s.tenant_id = app.current_tenant() for update;
  if not found then return query select 'gone'::text, null::text; return; end if;
  if a.status <> 'waiting' then return query select 'changed'::text, a.reason; return; end if;
  update admin.support_access s
     set status = case when approve then 'approved' else 'refused' end, consent_by = me, decided_at = now(),
         approval_expires_at = case when approve then now() + interval '24 hours' else null end
   where s.id = a.id;
  return query select (case when approve then 'approved' else 'refused' end)::text, a.reason;
end $$;
revoke all on function admin.decide_support_access(uuid, boolean) from public;
grant execute on function admin.decide_support_access(uuid, boolean) to proveandlaunch_app;
