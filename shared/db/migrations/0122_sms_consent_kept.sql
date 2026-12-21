-- Proof of consent kept after a number is deleted (finding S-373; owner, 21 Dec 2026: "yes - but notify customer
-- after 6 months that we will start charging for database storing after 6 months").
--
-- Until now a number's consent record (when, how and to what wording the person agreed, 0116) went with the number:
-- removed from a group at once, or purged 30 days after its group was deleted. A business asked to prove consent for a
-- text sent before then had nothing left. Now:
--  * messaging.consent_records: whenever a saved number with a consent record is deleted (removed from a group, or
--    purged with its group), a trigger keeps the proof: the number, the group's name and consent source, and when, how
--    and to what wording. Kept 4 years from the deletion (keep_until), then purged by the scheduled job. Business
--    content: forced RLS, the support gate, and only the owner (and scheduled work) reads it.
--  * Six months after a deletion the business is told, once per month of deletions, that storing proof kept that
--    long will be charged from then on (notices kind 'consent_storage'). charge_from records when that started. No
--    price is set yet: nothing is charged until the super admin publishes one, and the notice says the price is shown
--    before any charge.
--
-- Numbered 0122 (0121 reseller prices).
-- Undo (back up messaging.consent_records first; it is proof the business may need):
--   drop trigger contacts_keep_consent on messaging.contacts; drop function messaging.keep_consent();
--   drop function messaging.consent_storage_due(int); drop function messaging.purge_consent_records();
--   drop table messaging.consent_records; put notices_kind_check back from 0118 and purge_deleted_groups back from 0095.

create table messaging.consent_records (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references identity.tenants(id),
  msisdn bigint not null,
  group_name text not null,
  consent_source text,
  consent_at timestamptz,
  consent_how text,
  consent_words text,
  deleted_at timestamptz not null default now(),
  -- Four years from the deletion (owner, 21 Dec 2026): long enough for a complaint or a regulator's question.
  keep_until timestamptz not null default now() + interval '4 years',
  -- When the business was told that storing this proof is charged from then on (six months after the deletion).
  charge_from timestamptz
);
create index consent_records_lookup on messaging.consent_records(tenant_id, msisdn);
create index consent_records_due on messaging.consent_records(deleted_at) where charge_from is null;
create index consent_records_expiry on messaging.consent_records(keep_until);

alter table messaging.consent_records enable row level security;
alter table messaging.consent_records force row level security;
create policy tenant_isolation on messaging.consent_records
  using ((select app.is_platform()) or tenant_id = (select app.current_tenant()));
-- Business content: staff read it only in a support session the owner opened, and never write it.
create policy support_gate on messaging.consent_records as restrictive for all to public
  using (not (select app.is_staff()) or app.support_open(tenant_id)) with check (not (select app.is_staff()));
-- The group is gone, so the department rule can't apply: only the owner (and scheduled work) reads deleted numbers.
create policy owner_only on messaging.consent_records as restrictive for select
  using ((select app.is_platform()) or (select app.current_role()) in ('owner', 'system'));
grant select on messaging.consent_records to proveandlaunch_app;

-- Keeps the proof of every deleted number that had any (a consent record of its own, or its group's consent source).
-- Statement-level, so removing 50,000 numbers or purging a group is one insert. Security definer: the business that
-- removes a number never writes this table itself, so nobody can forge or edit a record.
create or replace function messaging.keep_consent() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  insert into messaging.consent_records(tenant_id, msisdn, group_name, consent_source, consent_at, consent_how, consent_words)
  select o.tenant_id, o.msisdn, coalesce(g.name, 'A deleted group'), g.consent_source, o.consent_at, o.consent_how, o.consent_words
    from old_rows o left join messaging.contact_groups g on g.id = o.group_id
   where o.consent_at is not null or g.consent_source is not null;
  return null;
end $$;
revoke all on function messaging.keep_consent() from public;
create trigger contacts_keep_consent after delete on messaging.contacts
  referencing old table as old_rows for each statement execute function messaging.keep_consent();

-- Businesses with proof kept six months or more that haven't been told yet (scheduled work only): marks those records
-- charge_from = now() and returns, per business, how many. At most p_limit businesses a run.
create or replace function messaging.consent_storage_due(p_limit int) returns table(tenant_id uuid, records bigint)
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not (app.is_platform() and app.current_user_id() = '00000000-0000-0000-0000-000000000000'::uuid) then
    raise exception 'scheduled work only' using errcode = '42501';
  end if;
  return query
  with due as (
    select distinct r.tenant_id from messaging.consent_records r
     where r.charge_from is null and r.deleted_at <= now() - interval '6 months'
     limit least(greatest(p_limit, 1), 500)
  ), marked as (
    update messaging.consent_records r set charge_from = now()
      from due where r.tenant_id = due.tenant_id and r.charge_from is null and r.deleted_at <= now() - interval '6 months'
    returning r.tenant_id
  )
  select m.tenant_id, count(*) from marked m group by 1;
end $$;
revoke all on function messaging.consent_storage_due(int) from public;
grant execute on function messaging.consent_storage_due(int) to proveandlaunch_app;

-- Removes proof past its four years (scheduled work only), in batches so one run never holds a long lock.
create or replace function messaging.purge_consent_records() returns int
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare n int;
begin
  if not (app.is_platform() and app.current_user_id() = '00000000-0000-0000-0000-000000000000'::uuid) then
    raise exception 'scheduled work only' using errcode = '42501';
  end if;
  with gone as (
    delete from messaging.consent_records where id in (select id from messaging.consent_records where keep_until < now() order by keep_until limit 10000)
    returning 1)
  select count(*) into n from gone;
  return n;
end $$;
revoke all on function messaging.purge_consent_records() from public;
grant execute on function messaging.purge_consent_records() to proveandlaunch_app;

-- purge_deleted_groups (0095), now removing a group's numbers before the group itself, so the trigger above still
-- finds the group's name and consent source (a cascade would delete the group first and lose them).
create or replace function messaging.purge_deleted_groups() returns int
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare n int; ids uuid[];
begin
  if not (select app.is_platform()) or (select app.is_staff()) then
    raise exception 'purge_deleted_groups is for the scheduled job' using errcode = 'insufficient_privilege';
  end if;
  -- In batches of 50 groups so one tick never holds a long lock; the next tick takes the rest.
  select array_agg(id) into ids from (select id from messaging.contact_groups where deleted_at < now() - interval '30 days' order by deleted_at limit 50) x;
  if ids is null then return 0; end if;
  delete from messaging.contacts where group_id = any(ids);
  delete from messaging.contact_groups where id = any(ids);
  get diagnostics n = row_count;
  return n;
end $$;

alter table messaging.notices drop constraint notices_kind_check;
alter table messaging.notices add constraint notices_kind_check check (kind in ('sender_decided', 'campaign_done', 'campaign_paused',
  'campaign_stopped', 'topup_paid', 'kyc_decided', 'low_balance', 'big_campaign', 'support_reply', 'email_complaints', 'consent_storage'));
