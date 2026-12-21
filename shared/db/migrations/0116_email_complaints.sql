-- 0116: spam complaints stop a business's newsletters (finding IND-017, docs/industry/marketing/RULES.md, rule 4).
--
-- Why: Gmail and Yahoo require bulk senders to keep spam complaints under 0.1% and never reach 0.3%; past that, mail
-- from the whole sending domain goes to spam or is refused, which hurts every business on the same email partner. So a
-- complaint the email partner reports is recorded on the email it was about, the person is unsubscribed (in the app),
-- and the business's rate over 30 days is worked out: at 0.1% its owner is warned, at 0.3% its newsletters stop going
-- out until the super admin has looked at it and lifts the pause.
--
--  * newsletter_recipients.complained_at: when the partner said this email was marked as spam.
--  * messaging.email_pauses: one row per business whose newsletters are paused; lifted rows stay as the record.
--  * messaging.email_complaint(via, ref): the job/webhook's only way to record one (system only, definer).
--  * messaging.claim_newsletter_emails: as in 0102, plus "not paused".
--  * messaging.notices kind 'email_complaints' for the warning and the pause.
--
-- Undo: restore messaging.claim_newsletter_emails from 0102; drop function messaging.email_complaint(text, text);
--   drop table messaging.email_pauses (copy it first if pauses matter); alter table messaging.newsletter_recipients
--   drop column complained_at; put back the notices kind check from 0099.

alter table messaging.newsletter_recipients add column complained_at timestamptz;
grant select (complained_at) on messaging.newsletter_recipients to proveandlaunch_app;
-- Complaints arrive as the partner's id for the email: find it without scanning.
create index newsletter_recipients_provider_ref on messaging.newsletter_recipients(via, provider_ref) where provider_ref is not null;

alter table messaging.notices drop constraint notices_kind_check;
alter table messaging.notices add constraint notices_kind_check check (kind in ('sender_decided', 'campaign_done', 'campaign_paused',
  'campaign_stopped', 'topup_paid', 'kyc_decided', 'low_balance', 'big_campaign', 'support_reply', 'email_complaints'));

create table messaging.email_pauses (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references identity.tenants(id),
  paused_at timestamptz not null default now(),
  -- The numbers that set it off, so the super admin and the owner see why.
  sent int not null check (sent >= 0),
  complaints int not null check (complaints >= 0),
  lifted_at timestamptz,
  lifted_by uuid references identity.users(id),
  lift_note text check (char_length(lift_note) <= 300),
  check ((lifted_at is null) = (lifted_by is null))
);
-- At most one pause in force per business.
create unique index email_pauses_open on messaging.email_pauses(tenant_id) where lifted_at is null;
create index on messaging.email_pauses(tenant_id);
alter table messaging.email_pauses enable row level security;
alter table messaging.email_pauses force row level security;
create policy tenant_read on messaging.email_pauses for select
  using ((select app.is_platform()) or tenant_id = (select app.current_tenant()));
-- Only the platform lifts a pause; a business can't lift its own.
create policy platform_lift on messaging.email_pauses for update
  using ((select app.is_platform())) with check ((select app.is_platform()));
grant select on messaging.email_pauses to proveandlaunch_app;
grant update (lifted_at, lifted_by, lift_note) on messaging.email_pauses to proveandlaunch_app;

-- Records one complaint. Returns the business, the address (to unsubscribe in the app), the 30-day numbers and whether
-- this complaint paused the business. Nothing happens for an unknown or already-counted email.
create or replace function messaging.email_complaint(p_via text, p_ref text)
returns table (tenant_id uuid, email text, sent int, complaints int, paused boolean)
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
-- The result columns share names with table columns; names in the body always mean the table's.
#variable_conflict use_column
declare r record; v_sent int; v_complaints int; v_paused boolean := false;
begin
  if not (app.is_platform() and app.current_user_id() = '00000000-0000-0000-0000-000000000000'::uuid) then
    raise exception 'only the scheduled job records complaints' using errcode = 'insufficient_privilege';
  end if;
  update messaging.newsletter_recipients v set complained_at = now()
   where v.via = p_via and v.provider_ref = p_ref and v.status = 'sent' and v.complained_at is null
  returning v.tenant_id t, v.email e into r;
  if r is null then return; end if;
  select count(*) filter (where v.status = 'sent'), count(*) filter (where v.complained_at is not null)
    into v_sent, v_complaints
    from messaging.newsletter_recipients v where v.tenant_id = r.t and v.sent_at > now() - interval '30 days';
  -- 0.3% is the mailbox providers' line; at least 3 complaints so one unhappy person in a small list doesn't stop it.
  if v_complaints >= 3 and v_complaints * 1000 >= v_sent * 3 then
    insert into messaging.email_pauses(tenant_id, sent, complaints) values (r.t, v_sent, v_complaints)
      on conflict (tenant_id) where lifted_at is null do nothing;
    v_paused := found;
  end if;
  return query select r.t, r.e, v_sent, v_complaints, v_paused;
end $$;
revoke all on function messaging.email_complaint(text, text) from public;
grant execute on function messaging.email_complaint(text, text) to proveandlaunch_app;

-- As 0102, with one more condition: a business whose newsletters are paused sends nothing until the pause is lifted.
create or replace function messaging.claim_newsletter_emails(p_limit int)
returns table (id bigint, newsletter_id uuid, tenant_id uuid, email text)
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not (app.is_platform() and app.current_user_id() = '00000000-0000-0000-0000-000000000000'::uuid) then
    raise exception 'only the scheduled job sends newsletters' using errcode = 'insufficient_privilege';
  end if;
  -- (Every column is qualified: the function's result columns share these names.)
  with stuck as (update messaging.newsletter_recipients sr set status = 'failed'
      where sr.status = 'sending' and sr.sent_at < now() - interval '15 minutes' returning sr.id sid, sr.newsletter_id snid)
  update messaging.newsletters k set status = 'done', finished_at = now()
   where k.status = 'sending' and k.id in (select st.snid from stuck st)
     and not exists (select 1 from messaging.newsletter_recipients v where v.newsletter_id = k.id and v.status in ('waiting', 'sending') and v.id not in (select st.sid from stuck st));
  return query with pick as (
      select x.id from (select v.id, row_number() over (partition by v.newsletter_id order by v.id) rn
          from messaging.newsletter_recipients v join messaging.newsletters k on k.id = v.newsletter_id
         where v.status = 'waiting' and k.status = 'sending'
           and identity.can_text(k.tenant_id) and messaging.feature_on(k.tenant_id, 'web') and messaging.feature_on(k.tenant_id, 'email')
           and not exists (select 1 from messaging.email_pauses ep where ep.tenant_id = k.tenant_id and ep.lifted_at is null)) x
       order by x.rn, x.id limit least(greatest(p_limit, 1), 500))
    -- `sent_at` marks when it was claimed until the provider answers; re-checked under the row lock.
    update messaging.newsletter_recipients v set status = 'sending', sent_at = now() from pick where v.id = pick.id and v.status = 'waiting'
    returning v.id, v.newsletter_id, v.tenant_id, v.email;
end $$;
