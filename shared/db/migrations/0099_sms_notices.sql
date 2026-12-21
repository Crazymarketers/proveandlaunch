-- SMS notices, banners, spending alerts and sensitive campaigns (BetaSMS spec, Phase 4a; owner, 21 Dec 2026: "build
-- everything in the document").
--
-- What the spec asks for, and how this migration answers it:
--
--  * Notifications ("sender ID registered or not, notified", "notifications" on the customer side): messaging.notices,
--    one row per thing a business should know, for a fixed audience (the owner, the SMS managers, everyone with SMS,
--    or one person). Triggers here write the ones the database already sees (a sender name decided, a campaign
--    finished, or paused or stopped by us); the app writes the rest from events and the scheduled job (a top-up paid,
--    an ID check decided, a low balance, a big campaign). messaging.notice_reads holds who has read what. Notices are
--    kept 90 days (purge_notices). A business session may only write one kind itself ('big_campaign', for the owner),
--    so nobody inside a business can put words in the platform's mouth.
--  * Banners ("notify customers of a platform issue affecting delivery", promo announcements): messaging.banners,
--    written by the super admin only, shown to every business or to chosen ones between two times.
--    messaging.my_banners() is the only way a business reads them.
--  * "Alert on messages above an amount": messaging.notice_settings (platform: a campaign over N credits and a
--    business spending over N credits in a day raise an alert for us; the low-balance level used when an owner hasn't
--    set one) and messaging.owner_alerts (an owner's own levels: tell me when my balance is below N credits, or when
--    someone in my business starts a campaign over N credits).
--  * Sensitive campaigns ("text never shown to staff"): campaigns.sensitive. Platform staff never see message text in
--    the app already (the console has no text reader); for a sensitive campaign the text is also hidden from everyone
--    in the business except the owner and the person who made it (the download leaves it blank and a retry needs one of
--    them). It is set when the campaign is made and can't be changed (no update grant), and repeats keep it.
--
-- Undo (take a copy of messaging.notices first if they matter; nothing else holds data that isn't here):
--   drop trigger notice_sender on messaging.sender_ids; drop trigger notice_campaign on messaging.campaigns;
--   drop function messaging.notice_sender(); drop function messaging.notice_campaign();
--   drop function messaging.my_banners(); drop function messaging.my_alert_rules(); drop function messaging.purge_notices();
--   drop function messaging.big_spenders(timestamptz, interval);
--   drop table messaging.notice_reads, messaging.notices, messaging.banners, messaging.notice_settings, messaging.owner_alerts;
--   drop policy sensitive_fill on messaging.campaign_recipients; drop function messaging.may_fill(uuid);
--   alter table messaging.campaigns drop column sensitive;

-- ---------- Notices ----------

create table messaging.notices (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references identity.tenants(id),
  -- Who sees it: the owner; the SMS managers (owner and marketing lead, who hold sms.manage); everyone with SMS; or one person.
  audience text not null check (audience in ('owner', 'managers', 'everyone', 'person')),
  user_id uuid references identity.users(id),
  kind text not null check (kind in ('sender_decided', 'campaign_done', 'campaign_paused', 'campaign_stopped', 'topup_paid',
    'kyc_decided', 'low_balance', 'big_campaign', 'support_reply')),
  text text not null check (char_length(text) between 1 and 300),
  -- Only a page inside the SMS area, so a notice can never send someone off the site.
  link text check (link ~ '^/sms(/[A-Za-z0-9_/-]*)?(\?[A-Za-z0-9=&_-]*)?$'),
  -- One notice per event: a low balance once a day, a campaign once. Null means "no dedupe".
  dedupe text check (char_length(dedupe) <= 120),
  created_at timestamptz not null default now(),
  check ((audience = 'person') = (user_id is not null)),
  unique (tenant_id, dedupe),
  -- Lets notice_reads tie its tenant_id to the notice's (finding S-287).
  unique (id, tenant_id)
);
-- The list pages by id within one business (finding S-289), so a quiet business never walks other businesses' rows.
create index notices_list on messaging.notices(tenant_id, id desc);
create index notices_person on messaging.notices(user_id) where user_id is not null;
create index notices_old on messaging.notices(created_at);

create table messaging.notice_reads (
  notice_id bigint not null,
  tenant_id uuid not null references identity.tenants(id),
  user_id uuid not null references identity.users(id),
  read_at timestamptz not null default now(),
  primary key (notice_id, user_id),
  foreign key (notice_id, tenant_id) references messaging.notices(id, tenant_id) on delete cascade
);
create index on messaging.notice_reads(tenant_id);
create index on messaging.notice_reads(user_id);

do $$
declare t text;
begin
  foreach t in array array['notices', 'notice_reads'] loop
    execute format('alter table messaging.%I enable row level security', t);
    execute format('alter table messaging.%I force row level security', t);
    execute format($p$create policy tenant_isolation on messaging.%I
      using ((select app.is_platform()) or tenant_id = (select app.current_tenant()))
      with check ((select app.is_platform()) or tenant_id = (select app.current_tenant()))$p$, t);
    -- Notice text quotes campaign and sender names, which are business content: staff read notices only in a support
    -- session the owner opened, and never write them (finding S-286). Scheduled work and consumers run as the system.
    execute format($p$create policy support_gate on messaging.%I as restrictive for all to public
      using (not (select app.is_staff()) or app.support_open(tenant_id)) with check (not (select app.is_staff()))$p$, t);
  end loop;
end $$;

-- Who reads a notice: its audience only. Scheduled work (system) and the platform see them all.
create policy audience on messaging.notices as restrictive for select
  using ((select app.is_platform()) or (select app.current_role()) = 'system' or audience = 'everyone'
    or (audience = 'owner' and (select app.current_role()) = 'owner')
    or (audience = 'managers' and (select app.current_role()) in ('owner', 'marketing_lead'))
    or (audience = 'person' and user_id = (select app.current_user_id())));
-- Who writes one: the platform and scheduled work, any kind; a business session only a big-campaign notice for its owner.
create policy who_writes on messaging.notices as restrictive for insert
  with check ((select app.is_platform()) or (select app.current_role()) = 'system'
    -- The key must be the campaign's own (finding S-287), so nobody can take a low-balance or event key first.
    or (kind = 'big_campaign' and audience = 'owner' and user_id is null and link is not null
        and dedupe = 'big_campaign:' || substr(link, 16) and link ~ '^/sms/campaigns/[0-9a-f-]{36}$'));
-- You mark only your own notices as read.
create policy own_reads on messaging.notice_reads as restrictive for all
  using ((select app.is_platform()) or (select app.current_role()) = 'system' or user_id = (select app.current_user_id()))
  with check (user_id = (select app.current_user_id()));

grant select on messaging.notices, messaging.notice_reads to proveandlaunch_app;
grant insert (tenant_id, audience, user_id, kind, text, link, dedupe) on messaging.notices to proveandlaunch_app;
grant insert (notice_id, tenant_id, user_id) on messaging.notice_reads to proveandlaunch_app;

-- Notices older than 90 days go for good (data kept no longer than it is useful). Scheduled job only.
create or replace function messaging.purge_notices() returns int
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare n int;
begin
  if not (app.is_platform() and app.current_user_id() = '00000000-0000-0000-0000-000000000000'::uuid) then
    raise exception 'only the scheduled job purges notices' using errcode = 'insufficient_privilege';
  end if;
  delete from messaging.notices where created_at < now() - interval '90 days';
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function messaging.purge_notices() from public;
grant execute on function messaging.purge_notices() to proveandlaunch_app;

-- A sender name decided: the SMS managers hear about it, with the reason when it was refused.
create or replace function messaging.notice_sender() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if new.status is distinct from old.status and new.status in ('approved', 'refused') then
    insert into messaging.notices(tenant_id, audience, kind, text, link, dedupe)
    values (new.tenant_id, 'managers', 'sender_decided',
      left(case when new.status = 'approved' then format('Sender ID %s is approved. You can send from it now.', new.sender)
        else format('Sender ID %s wasn''t approved.%s', new.sender, coalesce(' ' || new.note, '')) end, 300),
      '/sms/senders', format('sender:%s:%s:%s', new.id, new.status, extract(epoch from coalesce(new.decided_at, now()))::bigint));
  end if;
  return new;
end $$;
create trigger notice_sender after update of status on messaging.sender_ids
  for each row execute function messaging.notice_sender();

-- A campaign finished, or was paused or stopped by us: the person who pressed Send hears about it (scheduled sends
-- with nobody behind them, and repeats the system made, tell the owner instead).
create or replace function messaging.notice_campaign() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_kind text; v_text text;
  v_by text := coalesce(new.status_reason, '');
begin
  if new.status is not distinct from old.status then return new; end if;
  if new.status = 'done' then
    v_kind := 'campaign_done'; v_text := format('Campaign “%s” has finished sending.', new.name);
  elsif new.status = 'paused' and v_by <> 'by_business' then
    v_kind := 'campaign_paused';
    v_text := format('Campaign “%s” is paused%s.', new.name, case when v_by = 'by_platform' then ' by us. We’ll tell you why, or ask us under Support'
      when v_by in ('review', 'blocked') then ' while a word in it is checked' else '' end);
  elsif new.status = 'stopped' and v_by = 'by_platform' then
    v_kind := 'campaign_stopped'; v_text := format('Campaign “%s” was stopped by us. Ask us under Support if you need to know why.', new.name);
  else
    return new;
  end if;
  insert into messaging.notices(tenant_id, audience, user_id, kind, text, link, dedupe)
  values (new.tenant_id, case when new.started_by is null then 'owner' else 'person' end, new.started_by, v_kind, left(v_text, 300),
    '/sms/campaigns/' || new.id::text, format('campaign:%s:%s:%s', new.id, new.status, extract(epoch from now())::bigint))
  on conflict (tenant_id, dedupe) do nothing;
  return new;
end $$;
create trigger notice_campaign after update of status on messaging.campaigns
  for each row execute function messaging.notice_campaign();

-- ---------- Banners ----------

create table messaging.banners (
  id uuid primary key default gen_random_uuid(),
  -- info: news; issue: a problem affecting delivery (can't be hidden while it lasts); promo: an offer.
  tone text not null check (tone in ('info', 'issue', 'promo')),
  text text not null check (char_length(text) between 3 and 280),
  -- A page in the SMS area, or https elsewhere (a status page); shown as a link, never loaded.
  link text check (link ~ '^/sms(/[A-Za-z0-9_/-]*)?(\?[A-Za-z0-9=&_-]*)?$' or link ~ '^https://[A-Za-z0-9.-]+(/[A-Za-z0-9._~/?=&%-]*)?$'),
  -- Null: every business with SMS. Otherwise only these (at most 500, so one banner stays a small row).
  tenant_ids uuid[] check (tenant_ids is null or cardinality(tenant_ids) between 1 and 500),
  starts_at timestamptz not null default now(),
  ends_at timestamptz not null,
  ended_at timestamptz,
  created_by uuid references identity.users(id),
  created_at timestamptz not null default now(),
  check (ends_at > starts_at and ends_at <= starts_at + interval '90 days')
);
create index banners_live on messaging.banners(ends_at) where ended_at is null;
alter table messaging.banners enable row level security;
alter table messaging.banners force row level security;
create policy platform_only on messaging.banners using ((select app.is_platform())) with check ((select app.is_platform()));
grant select, insert on messaging.banners to proveandlaunch_app;
grant update (ended_at) on messaging.banners to proveandlaunch_app;

-- The banners showing now for the business in the session. The only way a business reads banners, so it never sees
-- which other businesses a banner went to.
create or replace function messaging.my_banners() returns table (id uuid, tone text, text text, link text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select b.id, b.tone, b.text, b.link from messaging.banners b
   where app.current_tenant() is not null and b.ended_at is null and now() between b.starts_at and b.ends_at
     and (b.tenant_ids is null or app.current_tenant() = any (b.tenant_ids))
   order by case b.tone when 'issue' then 0 when 'info' then 1 else 2 end, b.starts_at desc
   limit 3
$$;
revoke all on function messaging.my_banners() from public;
grant execute on function messaging.my_banners() to proveandlaunch_app;

-- ---------- Spending alerts ----------

create table messaging.notice_settings (
  id smallint primary key default 1 check (id = 1),
  -- A campaign expected to cost more than this raises an alert for us (null: off). In µcr, like every SMS price.
  campaign_over_ucr bigint check (campaign_over_ucr > 0),
  -- A business charged more than this in one day (UTC) raises an alert for us (null: off).
  day_over_ucr bigint check (day_over_ucr > 0),
  -- An owner who hasn't chosen a level is told when the balance falls below this many credits (null: off).
  low_balance_credits int check (low_balance_credits between 1 and 100000000),
  -- When the low-balance and big-day checks last ran, so they run at most hourly however often the job ticks.
  checked_at timestamptz,
  updated_at timestamptz not null default now(),
  updated_by uuid
);
insert into messaging.notice_settings(id, low_balance_credits) values (1, 500);
alter table messaging.notice_settings enable row level security;
alter table messaging.notice_settings force row level security;
create policy platform_only on messaging.notice_settings using ((select app.is_platform())) with check ((select app.is_platform()));
grant select on messaging.notice_settings to proveandlaunch_app;
grant update (campaign_over_ucr, day_over_ucr, low_balance_credits, checked_at, updated_at, updated_by) on messaging.notice_settings to proveandlaunch_app;

create table messaging.owner_alerts (
  tenant_id uuid primary key references identity.tenants(id),
  -- Tell the owner when the balance is below this many credits. Null: use the platform's level; 0: never.
  low_balance_credits int check (low_balance_credits between 0 and 100000000),
  -- Tell the owner when someone else starts a campaign expected to cost more than this (null: never). µcr.
  campaign_over_ucr bigint check (campaign_over_ucr > 0),
  updated_at timestamptz not null default now(),
  updated_by uuid
);
alter table messaging.owner_alerts enable row level security;
alter table messaging.owner_alerts force row level security;
create policy tenant_isolation on messaging.owner_alerts
  using ((select app.is_platform()) or tenant_id = (select app.current_tenant()))
  with check ((select app.is_platform()) or tenant_id = (select app.current_tenant()));
-- Business settings: only the owner changes them; staff can't change their own business's money alerts (rule 3 in spirit).
create policy owner_writes on messaging.owner_alerts as restrictive for all
  using (true)
  with check ((select app.current_role()) = 'owner' and updated_by = (select app.current_user_id()));
grant select, insert, update on messaging.owner_alerts to proveandlaunch_app;

-- The levels that apply to the business in the session: the owner's own, else the platform's low-balance level.
create or replace function messaging.my_alert_rules() returns table (low_balance_credits int, campaign_over_ucr bigint, platform_low_balance int)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce(o.low_balance_credits, s.low_balance_credits), o.campaign_over_ucr, s.low_balance_credits
    from messaging.notice_settings s left join messaging.owner_alerts o on o.tenant_id = app.current_tenant()
   where app.current_tenant() is not null
$$;
revoke all on function messaging.my_alert_rules() from public;
grant execute on function messaging.my_alert_rules() to proveandlaunch_app;

-- Businesses that sent texts lately, with what they were charged since [p_since] and their low-balance level, for the
-- hourly check. Platform system context only (the scheduled job): it reads every business's spending.
create or replace function messaging.big_spenders(p_since timestamptz, p_active interval)
returns table (tenant_id uuid, charged_ucr bigint, low_balance_credits int)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not (app.is_platform() and app.current_user_id() = '00000000-0000-0000-0000-000000000000'::uuid) then
    raise exception 'only the scheduled job reads every business''s spending' using errcode = 'insufficient_privilege';
  end if;
  return query
    select m.tenant_id, coalesce(sum(m.price_ucr) filter (where m.accepted_at >= p_since), 0)::bigint,
           coalesce(o.low_balance_credits, (select s.low_balance_credits from messaging.notice_settings s))
      from messaging.messages m left join messaging.owner_alerts o on o.tenant_id = m.tenant_id
     where m.accepted_at >= now() - p_active
     group by m.tenant_id, o.low_balance_credits
     limit 5000;
end $$;
revoke all on function messaging.big_spenders(timestamptz, interval) from public;
grant execute on function messaging.big_spenders(timestamptz, interval) to proveandlaunch_app;

-- ---------- Sensitive campaigns ----------

alter table messaging.campaigns add column sensitive boolean not null default false;
-- Set when the campaign is made; there is no update grant, so it can't be switched off to read the text later.
grant insert (sensitive) on messaging.campaigns to proveandlaunch_app;

-- Only the owner, the maker and scheduled work may add numbers to a sensitive campaign (finding S-282): anyone else
-- could add their own number, send it and read the text on their phone. The app refuses first; this is the backstop.
create or replace function messaging.may_fill(p_campaign uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce((select not c.sensitive or app.is_platform() or coalesce(app.current_role(), 'system') in ('owner', 'system')
                          or c.created_by = app.current_user_id()
                     from messaging.campaigns c where c.id = p_campaign), true)
$$;
revoke all on function messaging.may_fill(uuid) from public;
grant execute on function messaging.may_fill(uuid) to proveandlaunch_app;
create policy sensitive_fill on messaging.campaign_recipients as restrictive for insert
  with check (messaging.may_fill(campaign_id));
