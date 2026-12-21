-- SMS for every department, allowances per person, and detailed reports (owner, 20 Dec 2026).
--
-- The owner asked for every department (sales, marketing, research, front desk) to have its own SMS space, for the
-- owner to give any staff member an SMS allowance, and for staff to pull detailed delivery reports. Until now only the
-- owner and the Marketing department could send, and everyone who could send saw every campaign in the business.
--
--  * campaigns.department: which department sent it, taken from the signed session (never from the insert), like
--    created_by. started_by records who pressed Send, whose allowance it counts against.
--  * Who sees what (restrictive policies, on top of the business's own row-level security): the owner sees every
--    campaign and message; a department lead (marketing lead, sales co-admin, sales manager, research co-admin) sees
--    their department's; everyone else sees the campaigns they made or started. Messages that came in through the
--    API or SMPP have no person behind them, so only the owner and the marketing lead (sms.manage) see those.
--  * sms_allowances: what each staff member may spend on SMS, set only by the owner, never by the person themselves
--    (rule 3, nobody changes their own limits). No row means no sending, apart from the owner. Existing marketing
--    people get "no limit" below, so nothing that works today stops working.
--  * platform_traffic / platform_messages: the super admin's traffic view across every business. Message details
--    only, never the text, and the number shown with its last three digits hidden, so the console can trace a
--    delivery problem without opening a support session (the text and full number stay behind the support gate).
--
-- Numbered 0091: 0089 is the last on main and 0090 is taken by the per-person services pull request (0085 and 0086 are this PR's earlier SMS migrations).
-- Undo: drop policy department_scope on messaging.campaigns, messages, message_texts, campaign_recipients,
-- message_retries, inbound_messages; drop table messaging.sms_allowances; drop functions messaging.department_of, is_department_lead,
-- sees_campaign, guard_campaign_department, platform_traffic, platform_messages, platform_message_days,
-- platform_campaigns, platform_set_campaign_cap; revoke update (classes) on messaging.api_keys from proveandlaunch_app; drop trigger
-- guard_campaign_department; alter table messaging.campaigns drop column department, started_by, allowance_ucr; and
-- re-run messaging.set_campaign_state and messaging.cancel_message from 0085_messaging.sql.

-- ---------- Departments ----------

-- The department a business role belongs to. The owner is their own "department": what they send is the business's.
create or replace function messaging.department_of(p_role text) returns text
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case
    when p_role = 'owner' then 'owner'
    when p_role in ('marketing_lead', 'marketing_member') then 'marketing'
    when p_role in ('co_admin_sales', 'sales_manager', 'sales') then 'sales'
    when p_role in ('co_admin_research', 'research') then 'research'
    when p_role = 'front_desk' then 'front_desk'
  end
$$;

-- Roles that see their whole department's SMS, not only their own (decision 0001's co-admins and leads).
create or replace function messaging.is_department_lead(p_role text) returns boolean
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select coalesce(p_role in ('marketing_lead', 'co_admin_sales', 'sales_manager', 'co_admin_research'), false)
$$;
grant execute on function messaging.department_of(text), messaging.is_department_lead(text) to proveandlaunch_app;

alter table messaging.campaigns add column department text;
alter table messaging.campaigns add column started_by uuid;
-- What Send expected the campaign to cost (µcr), so the sender's allowance can hold back what is still to go out.
alter table messaging.campaigns add column allowance_ucr bigint check (allowance_ucr >= 0);

-- Campaigns made so far came from the Marketing area, or from the owner.
update messaging.campaigns c set department = case when u.role = 'owner' then 'owner' else 'marketing' end
  from identity.users u where u.id = c.created_by;
update messaging.campaigns set department = 'marketing' where department is null;
alter table messaging.campaigns alter column department set not null;
alter table messaging.campaigns add constraint campaigns_department check (department in ('owner','marketing','sales','research','front_desk'));
create index campaigns_department on messaging.campaigns(tenant_id, department, created_at desc);
create index campaigns_people on messaging.campaigns(tenant_id, started_by) where started_by is not null;
-- The app writes only the estimate; department comes from the session and started_by from set_campaign_state.
grant insert (department) on messaging.campaigns to proveandlaunch_app;
grant update (allowance_ucr) on messaging.campaigns to proveandlaunch_app;

-- Department and starter come from the signed session, never from what the app sent (accountability rule), and
-- neither changes afterwards except through the definer functions.
create or replace function messaging.guard_campaign_department() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if app.is_platform() or app.current_role() = 'system' then return new; end if;
  -- No signed session at all: the owner role doing maintenance (or a test fixture). The column's check still applies.
  if app.current_role() is null then
    if tg_op = 'INSERT' then new.department := coalesce(new.department, 'marketing'); end if;
    return new;
  end if;
  if tg_op = 'INSERT' then
    new.department := messaging.department_of(app.current_role());
    new.started_by := null;
    if new.department is null then
      raise exception 'this role can''t make SMS campaigns' using errcode = 'insufficient_privilege';
    end if;
    return new;
  end if;
  if (new.department, new.started_by) is distinct from (old.department, old.started_by)
     and current_user <> (select tableowner from pg_tables where schemaname = 'messaging' and tablename = 'campaigns') then
    raise exception 'a campaign''s department and sender can''t be changed' using errcode = 'insufficient_privilege';
  end if;
  return new;
end $$;
create trigger guard_campaign_department before insert or update on messaging.campaigns
  for each row execute function messaging.guard_campaign_department();

-- Whether the signed-in person may see a campaign: the owner and scheduled work see all; a lead sees their
-- department's; anyone else sees what they made or started. The platform keeps its own path (and the support gate).
create or replace function messaging.sees_campaign(p_department text, p_created_by uuid, p_started_by uuid) returns boolean
language sql stable set search_path = pg_catalog, pg_temp as $$
  -- coalesce: a campaign nobody has started yet has a null started_by, and "null" must mean no, never unknown.
  select coalesce(app.is_platform() or app.current_role() in ('owner', 'system')
      or p_created_by = app.current_user_id() or p_started_by = app.current_user_id()
      or (messaging.is_department_lead(app.current_role()) and p_department = messaging.department_of(app.current_role())), false)
$$;
grant execute on function messaging.sees_campaign(text, uuid, uuid) to proveandlaunch_app;

create policy department_scope on messaging.campaigns as restrictive for all
  using (messaging.sees_campaign(department, created_by, started_by))
  with check (messaging.sees_campaign(department, created_by, started_by));
-- A campaign's numbers and messages follow the campaign (the subquery runs under the campaign's own policies).
create policy department_scope on messaging.campaign_recipients as restrictive for all
  using ((select app.is_platform()) or (select app.current_role()) in ('owner', 'system')
         or exists (select 1 from messaging.campaigns c where c.id = campaign_id))
  with check ((select app.is_platform()) or (select app.current_role()) in ('owner', 'system')
         or exists (select 1 from messaging.campaigns c where c.id = campaign_id));
-- API and SMPP messages have no person or department behind them: only those who manage SMS (sms.manage) see them.
create policy department_scope on messaging.messages as restrictive for all
  using ((select app.is_platform()) or (select app.current_role()) in ('owner', 'system')
         or (campaign_id is null and (select app.current_role()) = 'marketing_lead')
         or (campaign_id is not null and exists (select 1 from messaging.campaigns c where c.id = campaign_id)));
create policy department_scope on messaging.message_texts as restrictive for all
  using ((select app.is_platform()) or (select app.current_role()) in ('owner', 'system')
         or exists (select 1 from messaging.messages m where m.id = message_id));
create policy department_scope on messaging.message_retries as restrictive for all
  using ((select app.is_platform()) or (select app.current_role()) in ('owner', 'system')
         or exists (select 1 from messaging.messages m where m.id = message_id))
  with check ((select app.is_platform()) or (select app.current_role()) in ('owner', 'system')
         or exists (select 1 from messaging.messages m where m.id = message_id));

-- Replies follow the message they answer (security review, 20 Dec 2026): with every department able to send, a STOP
-- to marketing's campaign must not show in the front desk's inbox. A reply nobody could match to a message has no
-- department, so only those who manage SMS see it.
create policy department_scope on messaging.inbound_messages as restrictive for all
  using ((select app.is_platform()) or (select app.current_role()) in ('owner', 'system', 'marketing_lead')
         or (reply_to is not null and exists (select 1 from messaging.messages m where m.id = reply_to)));

-- Every business role may now start, pause and stop the campaigns it can see; who may send at all is the app's
-- sms.send permission plus the allowance. Otherwise as in 0085: see that file for the reasons behind each step.
create or replace function messaging.set_campaign_state(p_id uuid, p_action text, p_start_at timestamptz default null) returns boolean
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare v record; n int; v_platform boolean := app.is_platform();
begin
  -- coalesce: a session with a business but no role must be refused, not let through by a null comparison.
  if not v_platform and (app.current_tenant() is null
       or (coalesce(app.current_role(), '') <> 'system' and messaging.department_of(app.current_role()) is null)) then
    raise exception 'set_campaign_state needs a business context' using errcode = 'insufficient_privilege';
  end if;
  -- The owner role bypasses RLS, so the business's own campaigns, and this person's view of them, are picked out here.
  select * into v from messaging.campaigns c where c.id = p_id and (v_platform or c.tenant_id = app.current_tenant()) for update;
  if v.id is null then return false; end if;
  if not v_platform and not messaging.sees_campaign(v.department, v.created_by, v.started_by) then return false; end if;
  if p_action in ('start','resume') and not v_platform then
    perform pg_advisory_xact_lock(hashtextextended('sms-campaign-running:' || v.tenant_id::text, 0));
    if (select count(*) from messaging.campaigns c where c.tenant_id = v.tenant_id and c.status in ('running','paused') and c.id <> p_id)
         >= messaging.campaign_limit(v.tenant_id, 'max_running') then
      raise exception 'too many running campaigns' using errcode = 'check_violation', hint = 'campaign_running';
    end if;
  end if;
  if p_action = 'start' and v.status = 'draft' and not v_platform then
    if p_start_at is not null and (p_start_at > now() + interval '30 days') then return false; end if;
    select count(*) into n from messaging.campaign_recipients r where r.campaign_id = p_id;
    if n = 0 then return false; end if;
    -- Whoever presses Send is recorded from the session: their allowance is the one it counts against.
    update messaging.campaigns set status = 'running', status_reason = null, recipients = n, start_at = coalesce(p_start_at, now()),
           started_at = now(), started_by = app.current_user_id() where id = p_id;
  elsif p_action = 'pause' and v.status = 'running' then
    update messaging.campaigns set status = 'paused', status_reason = case when v_platform then 'by_platform' else 'by_business' end where id = p_id;
  elsif p_action = 'resume' and v.status = 'paused' and (v_platform or coalesce(v.status_reason, '') not in ('by_platform','review','blocked')) then
    update messaging.campaigns set status = 'running', status_reason = null,
           reviewed = reviewed or (v_platform and v.status_reason = 'review'), screened_at = null
     where id = p_id;
  elsif p_action = 'stop' and v.status in ('draft','running','paused') then
    update messaging.campaigns set status = 'stopped', status_reason = case when v_platform then 'by_platform' else 'by_business' end, finished_at = now() where id = p_id;
    update messaging.messages set status = 'cancelled', done_at = now()
     where campaign_id = p_id and tenant_id = v.tenant_id and status in ('scheduled','queued','held');
  else
    return false;
  end if;
  return true;
end $$;

-- Cancelling one message: any business role, but only a message the person can see (their department's rules).
create or replace function messaging.cancel_message(p_id bigint) returns boolean
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare n int; c uuid; ok boolean := true;
begin
  if app.current_tenant() is null or (coalesce(app.current_role(), '') <> 'system' and messaging.department_of(app.current_role()) is null) then
    raise exception 'cancel_message needs a business context' using errcode = 'insufficient_privilege';
  end if;
  select m.campaign_id into c from messaging.messages m where m.id = p_id and m.tenant_id = app.current_tenant();
  if coalesce(app.current_role(), '') not in ('owner', 'system') then
    if c is null then ok := app.current_role() = 'marketing_lead';
    else select messaging.sees_campaign(x.department, x.created_by, x.started_by) into ok from messaging.campaigns x where x.id = c;
    end if;
  end if;
  if not coalesce(ok, false) then return false; end if;
  update messaging.messages set status = 'cancelled', done_at = now()
   where id = p_id and tenant_id = app.current_tenant() and status in ('scheduled','queued');
  get diagnostics n = row_count;
  return n = 1;
end $$;

-- ---------- Allowances ----------

-- What one staff member may spend on SMS. kind: monthly (credits_ucr each calendar month, UTC), total (credits_ucr
-- from `since`, set again to top up), unlimited, or none. No row is the same as none. The owner needs no row.
create table messaging.sms_allowances (
  tenant_id uuid not null references identity.tenants(id),
  user_id uuid not null references identity.users(id),
  kind text not null check (kind in ('monthly', 'total', 'unlimited', 'none')),
  credits_ucr bigint not null default 0 check (credits_ucr between 0 and 1000000000000000),
  since timestamptz not null default now(),
  set_by uuid not null,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, user_id)
);
create index on messaging.sms_allowances(user_id);
alter table messaging.sms_allowances enable row level security;
alter table messaging.sms_allowances force row level security;
create policy tenant_isolation on messaging.sms_allowances
  using ((select app.is_platform()) or tenant_id = (select app.current_tenant()))
  with check ((select app.is_platform()) or tenant_id = (select app.current_tenant()));
-- The owner sees and sets everyone's; a person sees only their own; nobody sets their own (rule 3).
create policy owner_sets on messaging.sms_allowances as restrictive for all
  using ((select app.is_platform()) or (select app.current_role()) in ('owner', 'system') or user_id = (select app.current_user_id()))
  with check ((select app.current_role()) = 'owner' and user_id <> (select app.current_user_id())
              and set_by = (select app.current_user_id()));
grant select, insert, update (kind, credits_ucr, since, set_by, updated_at) on messaging.sms_allowances to proveandlaunch_app;

-- Marketing people already sending keep sending: they get "no limit", set in the owner's name so the owner can
-- change it. Businesses with no owner yet are skipped (nothing to send from).
insert into messaging.sms_allowances(tenant_id, user_id, kind, set_by)
select u.tenant_id, u.id, 'unlimited', (select o.id from identity.users o where o.tenant_id = u.tenant_id and o.role = 'owner' order by o.created_at limit 1)
  from identity.users u
 where u.role in ('marketing_lead', 'marketing_member') and u.tenant_id is not null
   and exists (select 1 from identity.users o where o.tenant_id = u.tenant_id and o.role = 'owner')
on conflict do nothing;

-- ---------- The super admin's traffic view ----------

-- Message counts across every business for a time window (at most 31 days), by business, network, door and status.
-- Counts only: no number, text or sender.
create or replace function messaging.platform_traffic(p_from timestamptz, p_to timestamptz, p_tenant uuid default null)
returns table (tenant_id uuid, network text, door text, status text, messages bigint, parts bigint)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select m.tenant_id, m.network, m.door, m.status, count(*), sum(m.parts)
    from messaging.messages m
   where app.is_platform() and m.accepted_at >= p_from and m.accepted_at < p_to and p_to - p_from <= interval '31 days'
     and (p_tenant is null or m.tenant_id = p_tenant)
   group by 1, 2, 3, 4
$$;
revoke all on function messaging.platform_traffic(timestamptz, timestamptz, uuid) from public;
grant execute on function messaging.platform_traffic(timestamptz, timestamptz, uuid) to proveandlaunch_app;

-- Messages per day and status, for the console's chart (same window rule).
create or replace function messaging.platform_message_days(p_from timestamptz, p_to timestamptz, p_tenant uuid default null)
returns table (day date, status text, messages bigint)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select (m.accepted_at at time zone 'UTC')::date, m.status, count(*)
    from messaging.messages m
   where app.is_platform() and m.accepted_at >= p_from and m.accepted_at < p_to and p_to - p_from <= interval '31 days'
     and (p_tenant is null or m.tenant_id = p_tenant)
   group by 1, 2
$$;
revoke all on function messaging.platform_message_days(timestamptz, timestamptz, uuid) from public;
grant execute on function messaging.platform_message_days(timestamptz, timestamptz, uuid) to proveandlaunch_app;

-- One page of messages for tracing a delivery problem: when each step happened, which partner carried it and the
-- error, newest first, 50 at most. The number keeps only its country code and network prefix (first 7 digits) and its last 2 digits and
-- the text is never returned. Filter by business, status, network, partner, or one message id (ref).
create or replace function messaging.platform_messages(p_from timestamptz, p_to timestamptz, p_tenant uuid, p_status text[],
  p_network text, p_partner uuid, p_ref text, p_before bigint, p_limit int)
returns table (id bigint, ref text, tenant_id uuid, door text, sender text, number_masked text, country text, network text,
  class text, parts smallint, status text, error_code text, price_ucr bigint, accepted_at timestamptz, release_at timestamptz,
  submitted_at timestamptz, done_at timestamptz, partner_id uuid, partner_ref text, attempts smallint)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select m.id, m.ref, m.tenant_id, m.door, m.sender, left(m.msisdn::text, 7) || '•••' || right(m.msisdn::text, 2),
         m.country, m.network, m.class, m.parts, m.status, m.error_code, m.price_ucr, m.accepted_at, m.release_at,
         m.submitted_at, m.done_at, r.partner_id, r.partner_ref, r.attempts
    from messaging.messages m left join messaging.message_routes r on r.message_id = m.id
   where app.is_platform() and p_to - p_from <= interval '31 days'
     and (p_ref is not null and m.ref = lower(p_ref) or p_ref is null and m.accepted_at >= p_from and m.accepted_at < p_to)
     and (p_tenant is null or m.tenant_id = p_tenant)
     and (p_status is null or m.status = any(p_status))
     and (p_network is null or m.network = p_network)
     and (p_partner is null or r.partner_id = p_partner)
     and (p_before is null or m.id < p_before)
   order by m.id desc
   limit least(greatest(p_limit, 1), 50)
$$;
revoke all on function messaging.platform_messages(timestamptz, timestamptz, uuid, text[], text, uuid, text, bigint, int) from public;
grant execute on function messaging.platform_messages(timestamptz, timestamptz, uuid, text[], text, uuid, text, bigint, int) to proveandlaunch_app;

-- Campaigns sending or paused across every business, for the console's queue screen: what each one is, how fast it
-- may go and how far it has got. No text and no numbers. The rows sit behind the support gate, which stopping a
-- campaign for abuse must not need opening (the same reason as platform_campaign_info).
create or replace function messaging.platform_campaigns(p_tenant uuid default null)
returns table (id uuid, tenant_id uuid, name text, sender text, class text, department text, status text, status_reason text,
  per_minute int, platform_cap_per_minute int, recipients int, accepted int, refused int, started_at timestamptz)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select c.id, c.tenant_id, c.name, c.sender, c.class, c.department, c.status, c.status_reason, c.per_minute, c.platform_cap_per_minute,
         c.recipients, c.accepted, c.refused, c.started_at
    from messaging.campaigns c
   where app.is_platform() and c.status in ('running', 'paused') and (p_tenant is null or c.tenant_id = p_tenant)
   order by c.status, c.started_at desc nulls last
   limit 200
$$;
revoke all on function messaging.platform_campaigns(uuid) from public;
grant execute on function messaging.platform_campaigns(uuid) to proveandlaunch_app;

-- The super admin's speed ceiling for one campaign (null lifts it). The business's own speed is untouched; the gateway
-- uses the lower of the two. Returns the business, for the audit entry, or nothing if the campaign isn't found.
create or replace function messaging.platform_set_campaign_cap(p_id uuid, p_cap int) returns uuid
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare t uuid;
begin
  if not app.is_platform() then raise exception 'platform only' using errcode = 'insufficient_privilege'; end if;
  if p_cap is not null and (p_cap < 1 or p_cap > 60000) then raise exception 'cap out of range' using errcode = 'check_violation'; end if;
  update messaging.campaigns set platform_cap_per_minute = p_cap where id = p_id and status in ('draft', 'running', 'paused') returning tenant_id into t;
  return t;
end $$;
revoke all on function messaging.platform_set_campaign_cap(uuid, int) from public;
grant execute on function messaging.platform_set_campaign_cap(uuid, int) to proveandlaunch_app;

-- The super admin sets which kinds of message a business's API key may send (finding S-052 kept that to the platform:
-- guard_api_key refuses the change from anyone else). Until now no screen could, so the column had no grant.
grant update (classes) on messaging.api_keys to proveandlaunch_app;

-- The plain-words meaning of an error code, for the reports' "Why" column. Pure text (no table reads), so the app may call it.
grant execute on function messaging.gw_error_meaning(text, text) to proveandlaunch_app;
