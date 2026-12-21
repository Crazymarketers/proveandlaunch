-- SMS support chat and scheduled reports (BetaSMS spec, Phase 4b; owner, 21 Dec 2026: "build everything in the
-- document").
--
--  * "Chat with support", complaints: messaging.support_tickets and messaging.support_messages. A business member
--    opens a conversation about delivery, billing, a sender ID, their account or a complaint, optionally about one
--    campaign, and writes back and forth with our staff. Everything in it was written to us on purpose, so staff read
--    it without a support session (unlike the business's own data). Who in the business sees a conversation: the
--    person who opened it, and the SMS managers (owner, marketing lead). A business writes only its own side
--    (from_platform false); staff write only ours. A reply from us puts a notice in the opener's list (trigger).
--  * "Daily report at close of work, by link or email; reports in pieces; Excel and PDF": messaging.report_schedules.
--    A person asks for their own report every day, week or month at an hour (Lagos time), as Excel, CSV or PDF. The
--    scheduled job emails them a link only (never the report itself, so no numbers or texts sit in a mailbox); the
--    link opens the download after sign-in, under the same row-level security as the Reports page.
--
-- Undo (take a copy of the support tables first if conversations matter):
--   drop function messaging.support_open_count(uuid);
--   drop trigger guard_support_update on messaging.support_tickets; drop function messaging.guard_support_update();
--   drop trigger support_reply_notice on messaging.support_messages; drop function messaging.support_reply_notice();
--   drop function messaging.claim_report_schedules(int); drop table messaging.support_messages, messaging.support_tickets,
--   messaging.report_schedules;

-- ---------- Support conversations ----------

create table messaging.support_tickets (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  opened_by uuid not null references identity.users(id),
  topic text not null check (topic in ('delivery', 'billing', 'sender_id', 'account', 'complaint', 'other')),
  subject text not null check (char_length(subject) between 3 and 120),
  campaign_id uuid,
  status text not null default 'open' check (status in ('open', 'answered', 'closed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  closed_at timestamptz,
  -- Lets messages tie their tenant_id to the conversation's, so nobody can write into another business's conversation.
  unique (id, tenant_id),
  foreign key (campaign_id, tenant_id) references messaging.campaigns(id, tenant_id)
);
create index support_tickets_list on messaging.support_tickets(tenant_id, updated_at desc);
create index support_tickets_open on messaging.support_tickets(status, updated_at) where status <> 'closed';
create index on messaging.support_tickets(opened_by);

create table messaging.support_messages (
  id bigint generated always as identity primary key,
  ticket_id uuid not null,
  tenant_id uuid not null references identity.tenants(id),
  from_platform boolean not null,
  author_id uuid references identity.users(id),
  body text not null check (char_length(body) between 1 and 4000),
  created_at timestamptz not null default now(),
  foreign key (ticket_id, tenant_id) references messaging.support_tickets(id, tenant_id) on delete cascade
);
create index on messaging.support_messages(ticket_id, id);
create index on messaging.support_messages(tenant_id);

do $$
declare t text;
begin
  foreach t in array array['support_tickets', 'support_messages'] loop
    execute format('alter table messaging.%I enable row level security', t);
    execute format('alter table messaging.%I force row level security', t);
    execute format($p$create policy tenant_isolation on messaging.%I
      using ((select app.is_platform()) or tenant_id = (select app.current_tenant()))
      with check ((select app.is_platform()) or tenant_id = (select app.current_tenant()))$p$, t);
  end loop;
end $$;

-- Who in the business sees a conversation: the person who opened it and the SMS managers.
create policy who_sees on messaging.support_tickets as restrictive for all
  using ((select app.is_platform()) or (select app.current_role()) in ('owner', 'marketing_lead', 'system') or opened_by = (select app.current_user_id()));
-- Nobody opens a conversation in someone else's name; staff never open one for a business.
create policy own_name on messaging.support_tickets as restrictive for insert
  with check (not (select app.is_platform()) and opened_by = (select app.current_user_id()));
create policy who_sees on messaging.support_messages as restrictive for all
  using ((select app.is_platform()) or exists (select 1 from messaging.support_tickets s where s.id = ticket_id))
  -- Each side writes only as itself: staff as the platform, a business member as the business, always under their own name.
  with check (author_id = (select app.current_user_id()) and from_platform = (select app.is_platform())
    and ((select app.is_platform()) or exists (select 1 from messaging.support_tickets s where s.id = ticket_id and s.status <> 'closed')));

grant select on messaging.support_tickets, messaging.support_messages to proveandlaunch_app;
grant insert (id, tenant_id, opened_by, topic, subject, campaign_id) on messaging.support_tickets to proveandlaunch_app;
grant update (status, updated_at, closed_at) on messaging.support_tickets to proveandlaunch_app;
grant insert (ticket_id, tenant_id, from_platform, author_id, body) on messaging.support_messages to proveandlaunch_app;

-- A business may only move its conversation back to "waiting for us" (it wrote again) or close it, never touch a closed
-- one, fake our answer, or set its own times to sit at the top of our queue (finding S-291). Staff are not limited.
create or replace function messaging.guard_support_update() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if app.is_platform() then return new; end if;
  if old.status = 'closed' or new.status not in ('open', 'closed') then
    raise exception 'a business can only write again in, or close, an open conversation' using errcode = 'insufficient_privilege';
  end if;
  new.updated_at := now();
  new.closed_at := case when new.status = 'closed' then now() else null end;
  return new;
end $$;
create trigger guard_support_update before update on messaging.support_tickets
  for each row execute function messaging.guard_support_update();

-- A reply from us tells the person who opened the conversation (definer: staff can't write notices, finding S-286).
create or replace function messaging.support_reply_notice() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_by uuid; v_subject text;
begin
  if new.from_platform then
    select opened_by, subject into v_by, v_subject from messaging.support_tickets where id = new.ticket_id;
    insert into messaging.notices(tenant_id, audience, user_id, kind, text, link, dedupe)
    values (new.tenant_id, 'person', v_by, 'support_reply', left(format('We replied to “%s”.', v_subject), 300),
      '/sms/support/' || new.ticket_id::text, 'support:' || new.id::text)
    on conflict (tenant_id, dedupe) do nothing;
  end if;
  return new;
end $$;
create trigger support_reply_notice after insert on messaging.support_messages
  for each row execute function messaging.support_reply_notice();

-- How many conversations a business has open, counting ones the caller can't see (a member sees only their own), so
-- the app's limit of 10 open per business holds. Returns a count only.
create or replace function messaging.support_open_count(p_tenant uuid) returns int
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select count(*)::int from messaging.support_tickets
   where tenant_id = p_tenant and status <> 'closed' and (app.is_platform() or p_tenant = app.current_tenant())
$$;
revoke all on function messaging.support_open_count(uuid) from public;
grant execute on function messaging.support_open_count(uuid) to proveandlaunch_app;

-- ---------- Scheduled reports ----------

create table messaging.report_schedules (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  user_id uuid not null references identity.users(id),
  every text not null check (every in ('day', 'week', 'month')),
  -- The hour it goes out, Lagos time (close of work is 17 or 18).
  hour smallint not null check (hour between 0 and 23),
  format text not null check (format in ('xlsx', 'csv', 'pdf')),
  next_at timestamptz not null,
  last_sent_at timestamptz,
  created_at timestamptz not null default now()
);
create index on messaging.report_schedules(tenant_id);
create index on messaging.report_schedules(user_id);
create index report_schedules_due on messaging.report_schedules(next_at);
alter table messaging.report_schedules enable row level security;
alter table messaging.report_schedules force row level security;
create policy tenant_isolation on messaging.report_schedules
  using ((select app.is_platform()) or tenant_id = (select app.current_tenant()))
  with check ((select app.is_platform()) or tenant_id = (select app.current_tenant()));
-- Each person keeps only their own (the report is theirs: what they may see). Scheduled work moves next_at.
create policy own_schedules on messaging.report_schedules as restrictive for all
  using ((select app.is_platform()) or (select app.current_role()) = 'system' or user_id = (select app.current_user_id()))
  with check ((select app.is_platform()) or (select app.current_role()) = 'system' or user_id = (select app.current_user_id()));
grant select, delete on messaging.report_schedules to proveandlaunch_app;
grant insert (tenant_id, user_id, every, hour, format, next_at) on messaging.report_schedules to proveandlaunch_app;
grant update (next_at, last_sent_at) on messaging.report_schedules to proveandlaunch_app;

-- Claims the schedules that are due, for the scheduled job only (platform system context): it reads every business's.
-- A claimed schedule is left alone by other runs for 15 minutes while its email goes out outside any transaction; its
-- next_at doesn't move until the job has sent it, so a retry uses the same email key and never sends twice (S-290).
alter table messaging.report_schedules add column claimed_until timestamptz;
create or replace function messaging.claim_report_schedules(p_limit int)
returns table (id uuid, tenant_id uuid, user_id uuid, every text, hour smallint, format text, next_at timestamptz)
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not (app.is_platform() and app.current_user_id() = '00000000-0000-0000-0000-000000000000'::uuid) then
    raise exception 'only the scheduled job reads every schedule' using errcode = 'insufficient_privilege';
  end if;
  return query with due as (
      select s.id from messaging.report_schedules s
       where s.next_at <= now() and (s.claimed_until is null or s.claimed_until < now())
       order by s.next_at limit least(greatest(p_limit, 1), 500) for update skip locked)
    update messaging.report_schedules s set claimed_until = now() + interval '15 minutes' from due where s.id = due.id
    returning s.id, s.tenant_id, s.user_id, s.every, s.hour, s.format, s.next_at;
end $$;
revoke all on function messaging.claim_report_schedules(int) from public;
grant execute on function messaging.claim_report_schedules(int) to proveandlaunch_app;
grant update (claimed_until) on messaging.report_schedules to proveandlaunch_app;
