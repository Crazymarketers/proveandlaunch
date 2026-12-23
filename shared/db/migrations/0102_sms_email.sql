-- Email newsletters (BetaSMS spec phase 5b; owner, 21 Dec 2026: "build everything in the document"): "email
-- templates, newsletters with open rate". A business writes a newsletter, sends it from an address the super admin
-- approved, and sees how many opened it, clicked a link and unsubscribed. Emails go out through bulk email providers
-- behind one contract (platform/integrations/bulk-email.ts); platform email (Resend) is never used for campaigns
-- (Marketing rule 6).
--
--  * messaging.email_senders: the From addresses a business asked for, each with the postal address every email must
--    carry. A business can only ask; the super admin approves once the domain is set up with the provider.
--  * messaging.newsletters and messaging.newsletter_recipients: a newsletter and each address it goes to. Charged in
--    full when it starts (debit before delivery, no refunds: owner's rule of 11 Dec 2026). Who sees one: the person
--    who made it and the SMS managers. Each recipient gets a random token (only its hash is kept) for the open
--    pixel, link clicks and one-click unsubscribe.
--  * messaging.email_settings: the super admin's price per email (one row, platform only).
--
-- Undo (copy the tables first if newsletters matter): drop function messaging.canonical_email(text), messaging.email_traffic(), messaging.newsletter_event(text, text, int),
--   messaging.set_newsletter_email(bigint, text, text, text, text), messaging.claim_newsletter_emails(int), messaging.my_email_price(),
--   messaging.start_newsletter(uuid), messaging.guard_newsletter(), messaging.guard_newsletter_recipient(), messaging.guard_email_sender() cascade;
--   drop table messaging.newsletter_recipients, messaging.newsletters, messaging.email_senders, messaging.email_settings;
--   restore messaging.business_features_off_check without 'email' (0101's list).

create table messaging.email_senders (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  -- No line breaks or address punctuation, so the name can't show a different address in the From line (S-309).
  from_name text not null check (char_length(from_name) between 1 and 60 and from_name !~ '[<>",@\r\n]'),
  from_email text not null check (char_length(from_email) <= 254 and from_email ~ '^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$'),
  reply_to text check (char_length(reply_to) <= 254 and reply_to ~ '^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$'),
  -- Anti-spam law (CAN-SPAM and others): every marketing email carries the sender's postal address.
  postal_address text not null check (char_length(postal_address) between 10 and 200),
  status text not null default 'pending' check (status in ('pending', 'approved', 'refused')),
  note text check (char_length(note) <= 300),
  requested_by uuid not null references identity.users(id),
  decided_by uuid references identity.users(id),
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  unique (tenant_id, from_email),
  unique (id, tenant_id)
);
create index on messaging.email_senders(status) where status = 'pending';
create index on messaging.email_senders(requested_by);

create table messaging.email_settings (
  id int primary key default 1 check (id = 1),
  price_ucr_per_email bigint check (price_ucr_per_email > 0),
  updated_by uuid references identity.users(id),
  updated_at timestamptz not null default now()
);
insert into messaging.email_settings(id) values (1);

create table messaging.newsletters (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  name text not null check (char_length(name) between 1 and 80),
  sender_id uuid not null,
  subject text not null check (char_length(subject) between 1 and 150 and subject !~ '[\r\n]'),
  preheader text check (char_length(preheader) <= 150 and preheader !~ '[\r\n]'),
  -- What the business wrote: plain text with light formatting (paragraphs, # headings, **bold**, links), rendered
  -- and escaped by products/messaging/messaging/newsletter-render.ts. Never raw HTML.
  body text not null check (char_length(body) between 1 and 20000),
  -- The links in the body, in order: a click goes to /api/nl/c/<token>/<n> and is sent on only to links[n], so the
  -- click route can never be used to send someone anywhere else.
  links text[] not null default '{}' check (cardinality(links) <= 50),
  status text not null default 'draft' check (status in ('draft', 'sending', 'done', 'stopped')),
  recipients int not null default 0,
  price_ucr_per_email bigint,
  charged_credits int not null default 0,
  copy_of uuid,
  created_by uuid not null references identity.users(id),
  started_by uuid references identity.users(id),
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  unique (id, tenant_id),
  foreign key (sender_id, tenant_id) references messaging.email_senders(id, tenant_id)
);
create index on messaging.newsletters(tenant_id, created_at desc);
create index newsletters_sending on messaging.newsletters(status) where status = 'sending';
create index on messaging.newsletters(created_by);
create index on messaging.newsletters(sender_id);

create table messaging.newsletter_recipients (
  id bigint generated always as identity primary key,
  newsletter_id uuid not null,
  tenant_id uuid not null references identity.tenants(id),
  email text not null check (char_length(email) <= 254),
  status text not null default 'waiting' check (status in ('waiting', 'sending', 'sent', 'failed', 'opted_out')),
  token_hash text unique,
  via text,
  provider_ref text,
  sent_at timestamptz,
  opened_at timestamptz,
  opens int not null default 0,
  clicked_at timestamptz,
  clicks int not null default 0,
  unsubscribed_at timestamptz,
  unique (newsletter_id, email),
  foreign key (newsletter_id, tenant_id) references messaging.newsletters(id, tenant_id) on delete cascade
);
create index on messaging.newsletter_recipients(tenant_id);
create index newsletter_recipients_waiting on messaging.newsletter_recipients(newsletter_id, id) where status = 'waiting';
create index newsletter_recipients_sending on messaging.newsletter_recipients(sent_at) where status = 'sending';

-- A business may send newsletters from the site (`web`) and may use email (`email`): one more super admin switch.
alter table messaging.business_features drop constraint business_features_off_check,
  add constraint business_features_off_check check (off <@ array['api','smpp','web','address_book','repeats','scheduling','webhooks','exports','top_up','voice','email']::text[]
    and array_position(off, null) is null);

do $$
declare t text;
begin
  foreach t in array array['email_senders', 'newsletters', 'newsletter_recipients'] loop
    execute format('alter table messaging.%I enable row level security', t);
    execute format('alter table messaging.%I force row level security', t);
    execute format($p$create policy tenant_isolation on messaging.%I
      using ((select app.is_platform()) or tenant_id = (select app.current_tenant()))
      with check ((select app.is_platform()) or tenant_id = (select app.current_tenant()))$p$, t);
  end loop;
  -- Newsletters and their addresses are business content: staff only inside a support session, and never write.
  foreach t in array array['newsletters', 'newsletter_recipients'] loop
    execute format($p$create policy support_gate on messaging.%I as restrictive for all to public
      using (not (select app.is_staff()) or app.support_open(tenant_id)) with check (not (select app.is_staff()))$p$, t);
  end loop;
end $$;
alter table messaging.email_settings enable row level security;
alter table messaging.email_settings force row level security;
create policy platform_only on messaging.email_settings using ((select app.is_platform())) with check ((select app.is_platform()));

-- Who in the business sees a newsletter and its addresses: the person who made it and the SMS managers.
create policy who_sees on messaging.newsletters as restrictive for all
  using ((select app.is_platform()) or (select app.current_role()) in ('owner', 'marketing_lead', 'system') or created_by = (select app.current_user_id()))
  with check ((select app.is_platform()) or (select app.current_role()) in ('owner', 'marketing_lead', 'system') or created_by = (select app.current_user_id()));
create policy who_sees on messaging.newsletter_recipients as restrictive for all
  using ((select app.is_platform()) or (select app.current_role()) = 'system' or exists (select 1 from messaging.newsletters n where n.id = newsletter_id))
  with check ((select app.is_platform()) or (select app.current_role()) = 'system' or exists (select 1 from messaging.newsletters n where n.id = newsletter_id and n.status = 'draft'));

-- A sender is asked for (status pending, set by default); only the platform decides it.
grant select on messaging.email_senders to proveandlaunch_app;
grant insert (tenant_id, from_name, from_email, reply_to, postal_address, requested_by) on messaging.email_senders to proveandlaunch_app;
grant update (status, note, decided_by, decided_at) on messaging.email_senders to proveandlaunch_app;
grant select, update (price_ucr_per_email, updated_by, updated_at) on messaging.email_settings to proveandlaunch_app;
grant select on messaging.newsletters to proveandlaunch_app;
grant insert (tenant_id, name, sender_id, subject, preheader, body, links, recipients, copy_of, created_by) on messaging.newsletters to proveandlaunch_app;
-- Starting (and paying) is only messaging.start_newsletter; the app may only stop one (trigger below). No delete and no
-- change to the address count: a newsletter and who it went to stay as the record.
grant update (status) on messaging.newsletters to proveandlaunch_app;
-- Not token_hash, `via` or `provider_ref`: the token is for the recipient's links only and the provider is console-only.
grant select (id, newsletter_id, tenant_id, email, status, sent_at, opened_at, opens, clicked_at, clicks, unsubscribed_at) on messaging.newsletter_recipients to proveandlaunch_app;
grant insert (newsletter_id, tenant_id, email) on messaging.newsletter_recipients to proveandlaunch_app;

-- Only the platform decides a sender; a business's own rows stay as asked.
create or replace function messaging.guard_email_sender() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if current_user <> 'proveandlaunch_app' or app.is_platform() then return new; end if;
  raise exception 'only the platform decides a sender address' using errcode = 'insufficient_privilege';
end $$;
create trigger guard_email_sender before update on messaging.email_senders for each row execute function messaging.guard_email_sender();

-- Outside the definers, a newsletter only moves to "stopped" (from a draft or while sending). Sending is only ever
-- set by start_newsletter, which charges, so nobody can send one without paying for it.
create or replace function messaging.guard_newsletter() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if current_user <> 'proveandlaunch_app' then return new; end if;
  if not (new.status = 'stopped' and old.status in ('draft', 'sending')) then
    raise exception 'a newsletter can only be stopped here' using errcode = 'insufficient_privilege';
  end if;
  new.finished_at := now();
  return new;
end $$;
create trigger guard_newsletter before update on messaging.newsletters for each row execute function messaging.guard_newsletter();

-- An address goes only into a draft, re-read under a share lock so one added while Start is charging can't slip in
-- uncharged (the same race as S-298 for voice).
create or replace function messaging.guard_newsletter_recipient() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if current_user <> 'proveandlaunch_app' or app.is_platform() then return new; end if;
  perform 1 from messaging.newsletters where id = new.newsletter_id and status = 'draft' for share;
  if not found then raise exception 'addresses go only into a draft newsletter' using errcode = 'insufficient_privilege'; end if;
  return new;
end $$;
create trigger guard_newsletter_recipient before insert on messaging.newsletter_recipients for each row execute function messaging.guard_newsletter_recipient();

-- Starts a draft and charges for it in one step: the price per email the super admin set, times the real number of
-- addresses, whole credits rounded up, under the business's spend lock (finding S-025). Refuses a newsletter the
-- caller can't see, one that isn't a draft, a sender that isn't approved, a business that may not send email, no
-- price, or too few credits. Returns the credits charged.
create or replace function messaging.start_newsletter(p_id uuid) returns int
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare k messaging.newsletters; v_price bigint; v_credits int; v_balance bigint; v_sender text;
begin
  select * into k from messaging.newsletters where id = p_id for update;
  if k.id is null or k.tenant_id is distinct from app.current_tenant() or app.is_platform()
     or not (app.current_role() in ('owner', 'marketing_lead') or k.created_by = app.current_user_id()) then
    raise exception 'newsletter not found' using errcode = 'no_data_found';
  end if;
  if k.status <> 'draft' then raise exception 'newsletter already started' using errcode = 'check_violation'; end if;
  if not identity.can_text(k.tenant_id) or not messaging.feature_on(k.tenant_id, 'web') or not messaging.feature_on(k.tenant_id, 'email') then
    raise exception 'email sending is off for this business' using errcode = 'insufficient_privilege';
  end if;
  select status into v_sender from messaging.email_senders where id = k.sender_id;
  if v_sender is distinct from 'approved' then raise exception 'sender not approved' using errcode = 'check_violation'; end if;
  select count(*) into k.recipients from messaging.newsletter_recipients where newsletter_id = k.id;
  if k.recipients < 1 then raise exception 'newsletter has no addresses' using errcode = 'check_violation'; end if;
  select price_ucr_per_email into v_price from messaging.email_settings where id = 1;
  if v_price is null then raise exception 'no email price set' using errcode = 'check_violation'; end if;
  v_credits := ceil(v_price::numeric * k.recipients / 1000000.0)::int;
  perform pg_advisory_xact_lock(hashtextextended('billing.spend:' || k.tenant_id::text, 0));
  select coalesce(sum(delta), 0) into v_balance from billing.credit_ledger where tenant_id = k.tenant_id;
  if v_balance < v_credits then raise exception 'not enough credits: need %, have %', v_credits, v_balance using errcode = 'check_violation'; end if;
  insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id, op, units)
  values (k.tenant_id, -v_credits, format('Email newsletter, %s email%s', k.recipients, case when k.recipients = 1 then '' else 's' end), 'usage', app.current_user_id(), 'sms_email', k.recipients);
  update messaging.newsletters set status = 'sending', recipients = k.recipients, started_by = app.current_user_id(), started_at = now(),
    charged_credits = v_credits, price_ucr_per_email = v_price where id = k.id;
  return v_credits;
end $$;
revoke all on function messaging.start_newsletter(uuid) from public;
grant execute on function messaging.start_newsletter(uuid) to proveandlaunch_app;

-- One form of an email address per mailbox (identity.canonical_email, migration 0088: Gmail dots, +tags and sister
-- domains folded), so an address written another way can't get past an unsubscribe (S-307).
create or replace function messaging.canonical_email(p_email text) returns text
language sql immutable strict parallel safe set search_path = pg_catalog as $$ select identity.canonical_email(p_email) $$;
grant execute on function messaging.canonical_email(text) to proveandlaunch_app;

-- The price per email a business pays (the settings row is platform-only).
create or replace function messaging.my_email_price() returns bigint
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select price_ucr_per_email from messaging.email_settings where id = 1 and (app.current_tenant() is not null or app.is_platform())
$$;
revoke all on function messaging.my_email_price() from public;
grant execute on function messaging.my_email_price() to proveandlaunch_app;

-- The scheduled job's steps (platform system context only):
--  claim_newsletter_emails: up to N waiting addresses, in turns across newsletters, only for businesses still allowed
--    to send email; an address claimed but never handed to a provider ends failed after 15 minutes.
--  set_newsletter_email: records that an address was sent (with its token's hash) or failed.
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
           and identity.can_text(k.tenant_id) and messaging.feature_on(k.tenant_id, 'web') and messaging.feature_on(k.tenant_id, 'email')) x
       order by x.rn, x.id limit least(greatest(p_limit, 1), 500))
    -- `sent_at` marks when it was claimed until the provider answers; re-checked under the row lock.
    update messaging.newsletter_recipients v set status = 'sending', sent_at = now() from pick where v.id = pick.id and v.status = 'waiting'
    returning v.id, v.newsletter_id, v.tenant_id, v.email;
end $$;

create or replace function messaging.set_newsletter_email(p_id bigint, p_status text, p_via text, p_ref text, p_token_hash text) returns void
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not (app.is_platform() and app.current_user_id() = '00000000-0000-0000-0000-000000000000'::uuid) then
    raise exception 'only the scheduled job records newsletters' using errcode = 'insufficient_privilege';
  end if;
  -- 'sending' only records the token's hash before the provider is asked (S-306), so a link always works.
  if p_status = 'sending' then
    update messaging.newsletter_recipients set token_hash = p_token_hash where id = p_id and status = 'sending';
    return;
  end if;
  if p_status not in ('waiting', 'sent', 'failed', 'opted_out') then raise exception 'bad status %', p_status; end if;
  update messaging.newsletter_recipients set status = p_status, via = coalesce(p_via, via), provider_ref = coalesce(p_ref, provider_ref),
    token_hash = coalesce(p_token_hash, token_hash), sent_at = case when p_status = 'sent' then now() when p_status = 'waiting' then null else sent_at end
   where id = p_id;
  -- A newsletter with nothing left to send is done.
  update messaging.newsletters k set status = 'done', finished_at = now()
   where k.status = 'sending' and k.id = (select r.newsletter_id from messaging.newsletter_recipients r where r.id = p_id)
     and not exists (select 1 from messaging.newsletter_recipients v where v.newsletter_id = k.id and v.status in ('waiting', 'sending'));
end $$;

-- What a recipient's link did, found by its token's hash (the public open, click and unsubscribe routes, which run as
-- the scheduled job's system user because nobody is signed in). 'open' and 'click' count; 'unsubscribe' stamps the
-- time once. Returns the business and address (so the caller can put it on that business's opt-out list) and, for a
-- click, the stored link it may send the person to. Nothing for an unknown token.
create or replace function messaging.newsletter_event(p_token_hash text, p_kind text, p_link int)
returns table (tenant_id uuid, email text, link text)
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare r messaging.newsletter_recipients; v_link text;
begin
  if not (app.is_platform() and app.current_user_id() = '00000000-0000-0000-0000-000000000000'::uuid) then
    raise exception 'only the link routes record newsletter events' using errcode = 'insufficient_privilege';
  end if;
  if p_kind not in ('open', 'click', 'unsubscribe') or p_token_hash !~ '^[0-9a-f]{64}$' then return; end if;
  select * into r from messaging.newsletter_recipients x where x.token_hash = p_token_hash;
  if r.id is null then return; end if;
  if p_kind = 'click' then
    select n.links[p_link + 1] into v_link from messaging.newsletters n where n.id = r.newsletter_id;
    if v_link is null then return; end if;
  end if;
  -- Counts stop at 1,000 so a looping scanner can't grow a row for ever; the first time is what the reports use.
  update messaging.newsletter_recipients x set
    opens = case when p_kind in ('open', 'click') then least(x.opens + case when p_kind = 'open' then 1 else 0 end, 1000) else x.opens end,
    -- A click proves the email was opened even when images were blocked.
    opened_at = case when p_kind in ('open', 'click') then coalesce(x.opened_at, now()) else x.opened_at end,
    clicks = case when p_kind = 'click' then least(x.clicks + 1, 1000) else x.clicks end,
    clicked_at = case when p_kind = 'click' then coalesce(x.clicked_at, now()) else x.clicked_at end,
    unsubscribed_at = case when p_kind = 'unsubscribe' then coalesce(x.unsubscribed_at, now()) else x.unsubscribed_at end
   where x.id = r.id;
  return query select r.tenant_id, r.email, v_link;
end $$;

-- Newsletters for the console: per business, the last 30 days' newsletters, emails sent, opened and credits. Counts only.
create or replace function messaging.email_traffic()
returns table (tenant_id uuid, newsletters bigint, sent bigint, opened bigint, credits bigint)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select k.tenant_id, count(distinct k.id), count(v.id) filter (where v.status = 'sent'), count(v.id) filter (where v.opened_at is not null),
    coalesce((select sum(k2.charged_credits) from messaging.newsletters k2 where k2.tenant_id = k.tenant_id and k2.started_at > now() - interval '30 days'), 0)
    from messaging.newsletters k left join messaging.newsletter_recipients v on v.newsletter_id = k.id
   where app.is_platform() and k.started_at > now() - interval '30 days'
   group by k.tenant_id order by 3 desc limit 200
$$;

revoke all on function messaging.claim_newsletter_emails(int), messaging.set_newsletter_email(bigint, text, text, text, text),
  messaging.newsletter_event(text, text, int), messaging.email_traffic() from public;
grant execute on function messaging.claim_newsletter_emails(int), messaging.set_newsletter_email(bigint, text, text, text, text),
  messaging.newsletter_event(text, text, int), messaging.email_traffic() to proveandlaunch_app;
