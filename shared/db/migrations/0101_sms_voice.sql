-- Voice SMS (BetaSMS spec phase 5; owner, 21 Dec 2026: "build everything in the document"): "buy voice SMS, resend,
-- save voice". A business saves voice messages (text a voice reads out, or a recording it uploads), sends one to a
-- list of numbers, sees who answered, and sends again to those who didn't. Calls go out through voice broadcast
-- providers behind one contract (platform/integrations/voice-broadcast.ts), only between 08:00 and 20:00 Lagos time
-- (promotional hours), to numbers not on the shared opt-out list.
--
--  * messaging.voice_clips: saved voice messages. Business content (support gate). A recording is stored encrypted
--    with the business's own key (shared/security/crypto.ts encryptVoiceClip).
--  * messaging.voice_prices: the super admin's price per 30 seconds by calling code (platform only); a business reads
--    them through messaging.my_voice_prices().
--  * messaging.voice_campaigns and messaging.voice_calls: a send and each number in it. Charged in full when it starts
--    (debit before delivery, no refunds: owner's rule of 11 Dec 2026). Who sees a send: the person who made it and the
--    SMS managers (owner, marketing lead). The provider that carried a call (`via`) is never readable by the app role
--    outside the definer the job uses, so a business can't learn it.
--
-- Undo (copy the tables first if sends matter): drop function messaging.voice_traffic(); drop trigger guard_voice_campaign on messaging.voice_campaigns;
--   drop trigger guard_voice_call_insert on messaging.voice_calls; drop function messaging.guard_voice_call_insert();
--   restore messaging.business_features_off_check without 'voice' (0098's list);
--   drop function messaging.guard_voice_campaign(), messaging.start_voice_campaign(uuid), messaging.my_voice_prices(), messaging.claim_voice_calls(int),
--   messaging.voice_calls_to_check(int), messaging.set_voice_call(bigint, text, text, text, int);
--   drop table messaging.voice_calls, messaging.voice_campaigns, messaging.voice_clips, messaging.voice_prices;

create table messaging.voice_clips (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  name text not null check (char_length(name) between 1 and 80),
  kind text not null check (kind in ('tts', 'file')),
  tts_text text check (char_length(tts_text) between 1 and 600),
  language text not null default 'en' check (language in ('en', 'yo', 'ha', 'ig', 'pcm', 'fr')),
  voice text not null default 'female' check (voice in ('female', 'male')),
  mime text check (mime in ('audio/mpeg', 'audio/wav')),
  bytes int check (bytes between 1 and 1048576),
  audio_enc bytea,
  -- How long it plays, for the price (30-second blocks). Read from the file, or estimated from the words.
  seconds int not null check (seconds between 1 and 300),
  created_by uuid not null references identity.users(id),
  created_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (id, tenant_id),
  check ((kind = 'tts' and tts_text is not null and audio_enc is null) or (kind = 'file' and tts_text is null and audio_enc is not null and mime is not null and bytes is not null))
);
create index on messaging.voice_clips(tenant_id, created_at desc);
create index on messaging.voice_clips(created_by);

-- By calling code (234 for Nigeria, 2348 for a narrower range if needed): the longest matching code prices a number.
create table messaging.voice_prices (
  prefix text primary key check (prefix ~ '^[1-9][0-9]{0,5}$'),
  label text not null check (char_length(label) between 1 and 60),
  price_ucr_per_30s bigint not null check (price_ucr_per_30s > 0),
  updated_by uuid references identity.users(id),
  updated_at timestamptz not null default now()
);

create table messaging.voice_campaigns (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  name text not null check (char_length(name) between 1 and 80),
  clip_id uuid not null,
  status text not null default 'draft' check (status in ('draft', 'running', 'done', 'stopped')),
  recipients int not null default 0,
  price_ucr_per_call bigint,
  charged_credits int not null default 0,
  resend_of uuid,
  created_by uuid not null references identity.users(id),
  started_by uuid references identity.users(id),
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  unique (id, tenant_id),
  foreign key (clip_id, tenant_id) references messaging.voice_clips(id, tenant_id),
  foreign key (resend_of, tenant_id) references messaging.voice_campaigns(id, tenant_id)
);
create index on messaging.voice_campaigns(tenant_id, created_at desc);
create index voice_campaigns_running on messaging.voice_campaigns(status) where status = 'running';
create index on messaging.voice_campaigns(created_by);
create index on messaging.voice_campaigns(clip_id);

create table messaging.voice_calls (
  id bigint generated always as identity primary key,
  campaign_id uuid not null,
  tenant_id uuid not null references identity.tenants(id),
  msisdn bigint not null,
  status text not null default 'waiting' check (status in ('waiting', 'calling', 'answered', 'no_answer', 'busy', 'failed', 'opted_out')),
  via text,
  provider_ref text,
  seconds int,
  placed_at timestamptz,
  ended_at timestamptz,
  unique (campaign_id, msisdn),
  foreign key (campaign_id, tenant_id) references messaging.voice_campaigns(id, tenant_id) on delete cascade
);
create index on messaging.voice_calls(tenant_id);
create index voice_calls_waiting on messaging.voice_calls(campaign_id, id) where status = 'waiting';
create index voice_calls_calling on messaging.voice_calls(placed_at) where status = 'calling';

do $$
declare t text;
begin
  foreach t in array array['voice_clips', 'voice_campaigns', 'voice_calls'] loop
    execute format('alter table messaging.%I enable row level security', t);
    execute format('alter table messaging.%I force row level security', t);
    execute format($p$create policy tenant_isolation on messaging.%I
      using ((select app.is_platform()) or tenant_id = (select app.current_tenant()))
      with check ((select app.is_platform()) or tenant_id = (select app.current_tenant()))$p$, t);
    -- Business content: staff only inside a support session the business opened, and never write.
    execute format($p$create policy support_gate on messaging.%I as restrictive for all to public
      using (not (select app.is_staff()) or app.support_open(tenant_id)) with check (not (select app.is_staff()))$p$, t);
  end loop;
end $$;
alter table messaging.voice_prices enable row level security;
alter table messaging.voice_prices force row level security;
create policy platform_only on messaging.voice_prices using ((select app.is_platform())) with check ((select app.is_platform()));

-- A super admin switch for voice sending per business, beside the other SMS feature switches (0098; S-297).
alter table messaging.business_features drop constraint business_features_off_check,
  add constraint business_features_off_check check (off <@ array['api','smpp','web','address_book','repeats','scheduling','webhooks','exports','top_up','voice']::text[]
    and array_position(off, null) is null);

-- Who in the business sees a send and its calls: the person who made it and the SMS managers (and the scheduled job).
create policy who_sees on messaging.voice_campaigns as restrictive for all
  using ((select app.is_platform()) or (select app.current_role()) in ('owner', 'marketing_lead', 'system') or created_by = (select app.current_user_id()))
  with check ((select app.is_platform()) or (select app.current_role()) in ('owner', 'marketing_lead', 'system') or created_by = (select app.current_user_id()));
create policy who_sees on messaging.voice_calls as restrictive for all
  using ((select app.is_platform()) or (select app.current_role()) = 'system' or exists (select 1 from messaging.voice_campaigns c where c.id = campaign_id))
  with check ((select app.is_platform()) or (select app.current_role()) = 'system' or exists (select 1 from messaging.voice_campaigns c where c.id = campaign_id and c.status = 'draft'));

-- No delete: a voice message is only ever marked deleted, so the sends that used it keep their record (S-298).
grant select (id, tenant_id, name, kind, tts_text, language, voice, mime, bytes, seconds, created_by, created_at, deleted_at), insert on messaging.voice_clips to proveandlaunch_app;
grant select (audio_enc) on messaging.voice_clips to proveandlaunch_app;
grant update (name, deleted_at) on messaging.voice_clips to proveandlaunch_app;
grant select, insert, delete on messaging.voice_prices to proveandlaunch_app;
grant update (label, price_ucr_per_30s, updated_by, updated_at) on messaging.voice_prices to proveandlaunch_app;
grant select on messaging.voice_campaigns to proveandlaunch_app;
grant insert (tenant_id, name, clip_id, recipients, resend_of, created_by) on messaging.voice_campaigns to proveandlaunch_app;
-- Starting (and paying) is only messaging.start_voice_campaign; the app may only stop a send (trigger below). No
-- delete and no change to the number count: a send and the list of who was called stay as the record (S-298).
grant update (status) on messaging.voice_campaigns to proveandlaunch_app;
-- Not `via` or `provider_ref`: which provider carried a call is for the console only.
grant select (id, campaign_id, tenant_id, msisdn, status, seconds, placed_at, ended_at) on messaging.voice_calls to proveandlaunch_app;
grant insert (campaign_id, tenant_id, msisdn) on messaging.voice_calls to proveandlaunch_app;

-- A number goes only into a draft. The row-level check reads the send as it was when the statement began, so a number
-- added while Start is charging could slip into a send that is already running, uncharged (S-298). This re-reads the
-- send under a share lock, which waits for Start's row lock and then sees the committed status.
create or replace function messaging.guard_voice_call_insert() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if current_user <> 'proveandlaunch_app' or app.is_platform() then return new; end if;
  perform 1 from messaging.voice_campaigns where id = new.campaign_id and status = 'draft' for share;
  if not found then raise exception 'numbers go only into a draft voice send' using errcode = 'insufficient_privilege'; end if;
  return new;
end $$;
create trigger guard_voice_call_insert before insert on messaging.voice_calls for each row execute function messaging.guard_voice_call_insert();

-- Outside the platform and the scheduled job, a send's status only moves to "stopped" (from a draft or a running
-- send), and its numbers and name change only while it is a draft. Running is only ever set by start_voice_campaign,
-- which charges, so nobody can start a send without paying for it.
create or replace function messaging.guard_voice_campaign() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  -- Inside start_voice_campaign (a definer) the change runs as the table owner, not the app role: that path charges.
  -- Only the definers (start_voice_campaign, set_voice_call) change a send in other ways; they run as the table owner.
  if current_user <> 'proveandlaunch_app' then return new; end if;
  if new.status is distinct from old.status then
    if not (new.status = 'stopped' and old.status in ('draft', 'running')) then
      raise exception 'a voice send can only be stopped here' using errcode = 'insufficient_privilege';
    end if;
    new.finished_at := now();
    return new;
  end if;
  if old.status <> 'draft' then raise exception 'only a draft can be changed' using errcode = 'insufficient_privilege'; end if;
  return new;
end $$;
create trigger guard_voice_campaign before update on messaging.voice_campaigns for each row execute function messaging.guard_voice_campaign();

-- Starts a draft and charges for it in one step: every number priced by its longest matching calling code, 30-second
-- blocks of the message, whole credits rounded up, under the business's spend lock (the same lock every charge
-- takes, finding S-025). Refuses a send the caller can't see, one that isn't a draft, an unpriced number or too few
-- credits. Returns the credits charged.
create or replace function messaging.start_voice_campaign(p_id uuid) returns int
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare k messaging.voice_campaigns; v_blocks int; v_unpriced int; v_ucr numeric; v_credits int; v_balance bigint;
begin
  select * into k from messaging.voice_campaigns where id = p_id for update;
  if k.id is null or k.tenant_id is distinct from app.current_tenant() or app.is_platform()
     or not (app.current_role() in ('owner', 'marketing_lead') or k.created_by = app.current_user_id()) then
    raise exception 'voice send not found' using errcode = 'no_data_found';
  end if;
  if k.status <> 'draft' then raise exception 'voice send already started' using errcode = 'check_violation'; end if;
  -- A business that is suspended, has SMS off, or has sending from the site or voice switched off can't start (S-297).
  if not identity.can_text(k.tenant_id) or not messaging.feature_on(k.tenant_id, 'web') or not messaging.feature_on(k.tenant_id, 'voice') then
    raise exception 'voice sending is off for this business' using errcode = 'insufficient_privilege';
  end if;
  -- The real number of calls, not the count kept on the send, is what's charged and recorded (S-298).
  select count(*) into k.recipients from messaging.voice_calls where campaign_id = k.id;
  if k.recipients < 1 then raise exception 'voice send has no numbers' using errcode = 'check_violation'; end if;
  select ceil(seconds / 30.0)::int into v_blocks from messaging.voice_clips where id = k.clip_id and deleted_at is null;
  if v_blocks is null then raise exception 'voice message deleted' using errcode = 'check_violation'; end if;
  select count(*) filter (where p.price is null), coalesce(sum(p.price), 0) * v_blocks into v_unpriced, v_ucr
    from messaging.voice_calls c
    left join lateral (select vp.price_ucr_per_30s price from messaging.voice_prices vp where c.msisdn::text like vp.prefix || '%' order by length(vp.prefix) desc limit 1) p on true
   where c.campaign_id = k.id;
  if v_unpriced > 0 then raise exception 'voice send has % unpriced numbers', v_unpriced using errcode = 'check_violation'; end if;
  v_credits := ceil(v_ucr / 1000000.0)::int;
  perform pg_advisory_xact_lock(hashtextextended('billing.spend:' || k.tenant_id::text, 0));
  select coalesce(sum(delta), 0) into v_balance from billing.credit_ledger where tenant_id = k.tenant_id;
  if v_balance < v_credits then raise exception 'not enough credits: need %, have %', v_credits, v_balance using errcode = 'check_violation'; end if;
  if v_credits > 0 then
    insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id, op, units)
    values (k.tenant_id, -v_credits, format('Voice SMS, %s call%s', k.recipients, case when k.recipients = 1 then '' else 's' end), 'usage', app.current_user_id(), 'sms_voice', k.recipients);
  end if;
  update messaging.voice_campaigns set status = 'running', recipients = k.recipients, started_by = app.current_user_id(), started_at = now(),
    charged_credits = v_credits, price_ucr_per_call = (v_ucr / k.recipients)::bigint where id = k.id;
  return v_credits;
end $$;
revoke all on function messaging.start_voice_campaign(uuid) from public;
grant execute on function messaging.start_voice_campaign(uuid) to proveandlaunch_app;

-- The voice prices a business pays, by calling code (the table is platform-only).
create or replace function messaging.my_voice_prices() returns table (prefix text, label text, price_ucr_per_30s bigint)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select prefix, label, price_ucr_per_30s from messaging.voice_prices where app.current_tenant() is not null or app.is_platform() order by prefix
$$;
revoke all on function messaging.my_voice_prices() from public;
grant execute on function messaging.my_voice_prices() to proveandlaunch_app;

-- The scheduled job's three steps (platform system context only, so no business can run them):
--  claim_voice_calls: takes up to N waiting calls of running sends, oldest first, marks them calling (skip locked);
--  voice_calls_to_check: calls placed over 30 seconds ago with no outcome, with the provider that has them;
--  set_voice_call: records where a call went or how it ended.
create or replace function messaging.claim_voice_calls(p_limit int)
returns table (id bigint, campaign_id uuid, tenant_id uuid, msisdn bigint)
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not (app.is_platform() and app.current_user_id() = '00000000-0000-0000-0000-000000000000'::uuid) then
    raise exception 'only the scheduled job places voice calls' using errcode = 'insufficient_privilege';
  end if;
  -- A call claimed but never handed to a provider (the job stopped between the two) ends as failed after 15 minutes,
  -- so its send can finish (S-300).
  -- (Every column is qualified: the function's result columns share these names.)
  with stuck as (update messaging.voice_calls sc set status = 'failed', ended_at = now()
      where sc.status = 'calling' and sc.provider_ref is null and sc.placed_at < now() - interval '15 minutes' returning sc.id sid, sc.campaign_id scid)
  update messaging.voice_campaigns k set status = 'done', finished_at = now()
   where k.status = 'running' and k.id in (select st.scid from stuck st)
     -- The statement still sees the stuck calls as "calling", so they are left out by id.
     and not exists (select 1 from messaging.voice_calls v where v.campaign_id = k.id and v.status in ('waiting', 'calling') and v.id not in (select st.sid from stuck st));
  -- Turns across sends (each send's oldest waiting calls first, then the next round), so one big list can't hold up
  -- every other business (S-300); and only for businesses still allowed to send by voice (S-297).
  return query with pick as (
      select x.id from (select v.id, row_number() over (partition by v.campaign_id order by v.id) rn
          from messaging.voice_calls v join messaging.voice_campaigns k on k.id = v.campaign_id
         where v.status = 'waiting' and k.status = 'running'
           and identity.can_text(k.tenant_id) and messaging.feature_on(k.tenant_id, 'web') and messaging.feature_on(k.tenant_id, 'voice')) x
       order by x.rn, x.id limit least(greatest(p_limit, 1), 500))
    -- Re-checked under the row lock, so two runs at once never claim the same call.
    update messaging.voice_calls v set status = 'calling', placed_at = now() from pick where v.id = pick.id and v.status = 'waiting'
    returning v.id, v.campaign_id, v.tenant_id, v.msisdn;
end $$;

create or replace function messaging.voice_calls_to_check(p_limit int)
returns table (id bigint, campaign_id uuid, tenant_id uuid, via text, provider_ref text)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not (app.is_platform() and app.current_user_id() = '00000000-0000-0000-0000-000000000000'::uuid) then
    raise exception 'only the scheduled job checks voice calls' using errcode = 'insufficient_privilege';
  end if;
  return query select v.id, v.campaign_id, v.tenant_id, v.via, v.provider_ref from messaging.voice_calls v
    where v.status = 'calling' and v.provider_ref is not null and v.placed_at < now() - interval '30 seconds'
    order by v.placed_at limit least(greatest(p_limit, 1), 500);
end $$;

create or replace function messaging.set_voice_call(p_id bigint, p_status text, p_via text, p_ref text, p_seconds int) returns void
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not (app.is_platform() and app.current_user_id() = '00000000-0000-0000-0000-000000000000'::uuid) then
    raise exception 'only the scheduled job records voice calls' using errcode = 'insufficient_privilege';
  end if;
  update messaging.voice_calls set status = p_status, via = coalesce(p_via, via), provider_ref = coalesce(p_ref, provider_ref),
    seconds = coalesce(p_seconds, seconds), ended_at = case when p_status in ('answered', 'no_answer', 'busy', 'failed', 'opted_out') then now() else ended_at end
   where id = p_id;
  -- A send with nothing left to ring is done.
  update messaging.voice_campaigns k set status = 'done', finished_at = now()
   where k.status = 'running' and k.id = (select campaign_id from messaging.voice_calls where id = p_id)
     and not exists (select 1 from messaging.voice_calls v where v.campaign_id = k.id and v.status in ('waiting', 'calling'));
end $$;

revoke all on function messaging.claim_voice_calls(int), messaging.voice_calls_to_check(int), messaging.set_voice_call(bigint, text, text, text, int) from public;
grant execute on function messaging.claim_voice_calls(int), messaging.voice_calls_to_check(int), messaging.set_voice_call(bigint, text, text, text, int) to proveandlaunch_app;

-- Voice traffic for the console: per business, the last 30 days' sends, calls, answered calls and credits. Counts only.
create or replace function messaging.voice_traffic()
returns table (tenant_id uuid, sends bigint, calls bigint, answered bigint, credits bigint)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select k.tenant_id, count(distinct k.id), count(v.id), count(v.id) filter (where v.status = 'answered'),
    coalesce((select sum(k2.charged_credits) from messaging.voice_campaigns k2 where k2.tenant_id = k.tenant_id and k2.started_at > now() - interval '30 days'), 0)
    from messaging.voice_campaigns k left join messaging.voice_calls v on v.campaign_id = k.id
   where app.is_platform() and k.started_at > now() - interval '30 days'
   group by k.tenant_id order by 3 desc limit 200
$$;
revoke all on function messaging.voice_traffic() from public;
grant execute on function messaging.voice_traffic() to proveandlaunch_app;
