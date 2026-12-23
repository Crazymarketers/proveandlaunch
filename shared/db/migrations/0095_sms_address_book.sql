-- SMS address book, repeating campaigns and warning words (BetaSMS spec, Phase 1; asked 2026-12-21).
--
-- The owner's ask: "use the attached document to build the sms part of the app end to end ... keep what we have done
-- already, just add everything in the document". Phase 1 of that spec (sms/design/betasms-spec.md) needs:
--
--  * An address book: saved groups of numbers a business uploads once (xlsx, csv, txt or pasted), sees on a dashboard
--    with counts per network, splits by network, and sends to again. messaging.contact_groups and messaging.contacts.
--    They hold phone numbers the business collected, so they are business content: forced row-level security, the
--    support gate (staff read them only in a support session the owner opened, never write them), and the same
--    department scope as campaigns (migration 0091): the owner sees every group, a department lead their department's,
--    anyone else the groups they made. A deleted group is kept 30 days, then its numbers are removed for good
--    (messaging.purge_deleted_groups, run by the scheduled job), so a mistake can be undone but nothing lingers.
--  * Repeating campaigns ("all purpose schedule", "multiple scheduling"): a campaign can be sent again every day, week
--    or month. Each later send is its own scheduled campaign, made at Send with the same text and numbers, so it can be
--    paused or stopped on its own and is charged only when its messages are accepted. campaigns.repeat_of links them.
--  * Warning words shown in red before Send (spec business rule XIII): the super admin's 'warn' rules, and only
--    those, readable by a business through messaging.my_warn_words(). Spam, block and hold words stay hidden, so
--    nobody can learn the list to dodge it. The gateway already lets a 'warn' text through.
--  * The business's credit value (spec: "units presented in naira and units"): messaging.my_credit_value(), so a
--    balance in credits can also be shown in money. The credit value is the platform's own published rate.
--
-- Undo (no data outside these new objects is changed):
--   drop function messaging.purge_deleted_groups(); drop function messaging.my_warn_words();
--   drop function messaging.my_credit_value(); drop table messaging.contacts; drop table messaging.contact_groups;
--   drop function messaging.guard_contact_group();
--   drop function messaging.repeats_due(interval);
--   alter table messaging.campaigns drop column repeat_every, drop column repeat_total, drop column repeat_made,
--     drop column repeat_next_at, drop column repeat_of, drop column repeat_no;
--   (take a backup of messaging.contacts first if the address book is in use.)

-- ---------- Address book ----------

create table messaging.contact_groups (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  name text not null check (char_length(name) between 1 and 80),
  -- Where these people agreed to get texts (marketing rule 6), confirmed by the person who uploaded the list.
  consent_source text not null check (char_length(consent_source) between 3 and 200),
  -- Set from the signed session by the trigger below, never from what the app sends (accountability rule).
  department text not null check (department in ('owner','marketing','sales','research','front_desk')),
  created_by uuid references identity.users(id),
  size int not null default 0 check (size between 0 and 1000000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  -- Lets contacts tie their tenant_id to the group's, so no number can be put in another business's group.
  unique (id, tenant_id)
);
create index contact_groups_list on messaging.contact_groups(tenant_id, created_at desc) where deleted_at is null;
create index contact_groups_people on messaging.contact_groups(tenant_id, department, created_by);
create index contact_groups_deleted on messaging.contact_groups(deleted_at) where deleted_at is not null;

-- Most numbers a business keeps in its address book in all (finding S-243): about 250 MB at the most, so one
-- business can't fill the shared database. The app checks it under a per-business lock before every save.
create or replace function messaging.address_book_limit() returns bigint language sql immutable as $$ select 5000000::bigint $$;
grant execute on function messaging.address_book_limit() to proveandlaunch_app;

-- One row per number in a group (about 50 bytes, so a million fit in about 50 MB). The network is worked out once, at
-- upload (products/messaging/messaging numberPlace, the gateway's own prefix table), so counts and splits per network are cheap.
create table messaging.contacts (
  group_id uuid not null,
  tenant_id uuid not null references identity.tenants(id),
  msisdn bigint not null check (msisdn between 1000000 and 999999999999999),
  network text not null check (network ~ '^[a-z0-9_]{1,20}$'),
  -- An optional first name for greetings ("Hi Ada"); kept short and never required.
  name text check (char_length(name) <= 60),
  primary key (group_id, msisdn),
  foreign key (group_id, tenant_id) references messaging.contact_groups(id, tenant_id) on delete cascade
);
create index on messaging.contacts(tenant_id);
create index contacts_network on messaging.contacts(group_id, network);

-- Department and maker come from the signed session (the same rule as campaigns, migration 0091), and neither
-- changes afterwards. Size and updated_at are kept by the app inside the same transaction as the numbers.
create or replace function messaging.guard_contact_group() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  -- A business session must carry a role (finding S-247 hardening): only the owner role doing maintenance, with no
  -- business in the session at all, may write without one.
  if app.current_tenant() is not null and app.current_role() is null and not app.is_platform() then
    raise exception 'a business session needs a role to keep SMS contacts' using errcode = 'insufficient_privilege';
  end if;
  if app.is_platform() or app.current_role() = 'system' or app.current_role() is null then
    if tg_op = 'INSERT' then new.department := coalesce(new.department, 'marketing'); end if;
    return new;
  end if;
  if tg_op = 'INSERT' then
    new.department := messaging.department_of(app.current_role());
    new.created_by := app.current_user_id();
    new.deleted_at := null;
    if new.department is null then
      raise exception 'this role can''t keep SMS contacts' using errcode = 'insufficient_privilege';
    end if;
    return new;
  end if;
  if (new.department, new.created_by, new.tenant_id, new.created_at) is distinct from (old.department, old.created_by, old.tenant_id, old.created_at) then
    raise exception 'a contact group''s owner can''t be changed' using errcode = 'insufficient_privilege';
  end if;
  return new;
end $$;
create trigger guard_contact_group before insert or update on messaging.contact_groups
  for each row execute function messaging.guard_contact_group();

do $$
declare t text;
begin
  foreach t in array array['contact_groups','contacts'] loop
    execute format('alter table messaging.%I enable row level security', t);
    execute format('alter table messaging.%I force row level security', t);
    execute format($p$create policy tenant_isolation on messaging.%I
      using ((select app.is_platform()) or tenant_id = (select app.current_tenant()))
      with check ((select app.is_platform()) or tenant_id = (select app.current_tenant()))$p$, t);
    -- Business content: staff read it only in a support session the owner opened, and never write it.
    execute format($p$create policy support_gate on messaging.%I as restrictive for all to public
      using (not (select app.is_staff()) or app.support_open(tenant_id)) with check (not (select app.is_staff()))$p$, t);
  end loop;
end $$;

-- Who sees a group: the campaign rule (owner and scheduled work all, a lead their department's, others their own).
create policy department_scope on messaging.contact_groups as restrictive for all
  using (messaging.sees_campaign(department, created_by, null))
  with check (messaging.sees_campaign(department, created_by, null));
-- A group's numbers follow the group (the subquery runs under the group's own policies).
create policy department_scope on messaging.contacts as restrictive for all
  using ((select app.is_platform()) or (select app.current_role()) in ('owner', 'system')
         or exists (select 1 from messaging.contact_groups g where g.id = group_id))
  with check ((select app.is_platform()) or (select app.current_role()) in ('owner', 'system')
         or exists (select 1 from messaging.contact_groups g where g.id = group_id));

grant select on messaging.contact_groups, messaging.contacts to proveandlaunch_app;
grant insert (id, tenant_id, name, consent_source) on messaging.contact_groups to proveandlaunch_app;
grant update (name, size, updated_at, deleted_at) on messaging.contact_groups to proveandlaunch_app;
grant insert (group_id, tenant_id, msisdn, network, name) on messaging.contacts to proveandlaunch_app;
-- Removing one number from a group; whole groups are soft-deleted (deleted_at) and purged after 30 days.
grant delete on messaging.contacts to proveandlaunch_app;

-- Removes the numbers of groups deleted more than 30 days ago, and the groups (data safety rule: soft delete first,
-- then gone for good). For the scheduled job only (platform system context; staff and businesses are refused).
create or replace function messaging.purge_deleted_groups() returns int
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare n int;
begin
  if not (select app.is_platform()) or (select app.is_staff()) then
    raise exception 'purge_deleted_groups is for the scheduled job' using errcode = 'insufficient_privilege';
  end if;
  -- In batches of 50 groups so one tick never holds a long lock; the next tick takes the rest.
  with gone as (
    delete from messaging.contact_groups where id in (
      select id from messaging.contact_groups where deleted_at < now() - interval '30 days' order by deleted_at limit 50)
    returning 1)
  select count(*) into n from gone;
  return n;
end $$;
revoke all on function messaging.purge_deleted_groups() from public;
grant execute on function messaging.purge_deleted_groups() to proveandlaunch_app;

-- ---------- Repeating campaigns ----------

-- The first campaign of a series (the one the person sent) holds the plan: how often, how many sends in all, how
-- many are made so far and when the next is due. Each later send is made by the scheduled job a day before it is due
-- (products/messaging/messaging releaseRepeats), in the session of the person who pressed Send, so their allowance is checked
-- again then and every copy is a campaign of its own. repeat_next_at null means the series is done or was stopped.
alter table messaging.campaigns
  add column repeat_every text check (repeat_every in ('day','week','month')),
  add column repeat_total smallint check (repeat_total between 2 and 52),
  add column repeat_made smallint check (repeat_made between 1 and 52),
  add column repeat_next_at timestamptz,
  add column repeat_of uuid references messaging.campaigns(id) on delete set null,
  add column repeat_no smallint check (repeat_no between 2 and 52),
  add constraint campaigns_repeat_plan check ((repeat_every is null) = (repeat_total is null) and (repeat_total is null) = (repeat_made is null)
    and (repeat_made is null or repeat_made <= repeat_total) and (repeat_next_at is null or repeat_every is not null)),
  -- repeat_no may outlive repeat_of: deleting a first send (the 30-day business deletion) sets its copies' repeat_of
  -- to null and must not fail (finding S-246).
  add constraint campaigns_repeat_copy check ((repeat_of is null or repeat_no is not null) and (repeat_no is null or repeat_every is null));
create index campaigns_repeats on messaging.campaigns(repeat_of) where repeat_of is not null;
create index campaigns_repeat_due on messaging.campaigns(repeat_next_at) where repeat_next_at is not null;
grant insert (repeat_of, repeat_no) on messaging.campaigns to proveandlaunch_app;
grant update (repeat_every, repeat_total, repeat_made, repeat_next_at) on messaging.campaigns to proveandlaunch_app;

-- The series due for their next copy, for the scheduled job (system context only; the app can't run it as a business).
create or replace function messaging.repeats_due(p_ahead interval) returns table(id uuid, tenant_id uuid, started_by uuid)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not (select app.is_platform()) or (select app.is_staff()) then
    raise exception 'repeats_due is for the scheduled job' using errcode = 'insufficient_privilege';
  end if;
  return query select c.id, c.tenant_id, c.started_by from messaging.campaigns c
   where c.repeat_next_at is not null and c.repeat_next_at <= now() + p_ahead
   order by c.repeat_next_at limit 200;
end $$;
revoke all on function messaging.repeats_due(interval) from public;
grant execute on function messaging.repeats_due(interval) to proveandlaunch_app;

-- ---------- Warning words and the credit value ----------

-- The super admin's 'warn' rules only (pattern, reason and where they apply), for the red highlight before Send.
-- Spam, block and hold rules never leave the platform, so the list can't be learned and dodged.
create or replace function messaging.my_warn_words() returns table(pattern text, reason text, applies_to text, country text, network text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select r.pattern, r.reason, r.applies_to, r.country, r.network from messaging.content_rules r
   where r.action = 'warn' and app.current_tenant() is not null
   order by r.pattern limit 500
$$;
revoke all on function messaging.my_warn_words() from public;
grant execute on function messaging.my_warn_words() to proveandlaunch_app;

-- What one credit is worth in money (the platform's published credit value), so a business sees its balance both ways.
create or replace function messaging.my_credit_value() returns table(currency text, minor_per_credit numeric)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select v.currency, v.minor_per_credit from messaging.credit_value v where app.current_tenant() is not null
$$;
revoke all on function messaging.my_credit_value() from public;
grant execute on function messaging.my_credit_value() to proveandlaunch_app;
