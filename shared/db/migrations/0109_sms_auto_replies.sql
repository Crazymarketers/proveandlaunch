-- Automatic answers to HELP and STOP (docs/industry/sms/RULES.md, IND-024; owner, 21 Dec 2026: "You have permission
-- to update anything ... keep running until everything is built").
--
-- Where people can text back (a short code or phone number, in a country whose replies the super admin switched on
-- with "answer STOP and HELP", messaging.country_replies.stop_help since 0085), carriers and industry codes expect a
-- reply to HELP that says who is texting and how to stop, and one confirmation to STOP. Until now the switch was
-- stored but nothing answered (finding S-092 kept the wording as an open question). Now:
--
--  * messaging.auto_replies: each business's own wording (owner or marketing lead, sms.manage), at most 160
--    characters each so an answer is one text. Without a row, a plain default is sent (below); the owner screen says so.
--  * messaging.gw_auto_reply(id, country): the gateway asks it right after storing a HELP or STOP, with the phone's
--    country read from its calling code. It answers at most once per stored reply (a partner's resend finds the same
--    row), once a day per phone, number and word, at most 500 a day per business and the super admin's daily total for
--    the platform, so a script texting HELP can't make us send without end (SMS pumping). Only to a phone in the reply
--    number's own country and never to a blocked country (S-362: premium numbers abroad texting HELP), and only while
--    the business may text and sends from the site (S-363). The answer goes back on the partner the reply came from,
--    from the number it was sent to. It is not charged to the business: these are service texts the rules require,
--    and the caps keep the cost small.
--  * messaging.auto_reply_settings (one row, super admin): answers on or off for everyone, and the daily total.
--  * A STOP is still honoured whatever happens here: the opt-out job (processSmsReplies) records it as before. The
--    confirmation is only sent when the STOP was matched to a business, so the text names the right one.
--  * The opt-out line in marketing texts stays optional (owner, 21 Dec 2026, IND-020); this is not that.
--
-- Undo: drop function messaging.gw_auto_reply(bigint, text); drop table messaging.auto_replies, messaging.auto_reply_settings;
--   alter table messaging.inbound_messages drop column answered_at; put messaging.grant_gateway() back from 0106.

create table messaging.auto_replies (
  tenant_id uuid primary key references identity.tenants(id),
  help_text text check (char_length(btrim(help_text)) between 10 and 160),
  stop_text text check (char_length(btrim(stop_text)) between 10 and 160),
  updated_by uuid not null,
  updated_at timestamptz not null default now()
);
alter table messaging.auto_replies enable row level security;
alter table messaging.auto_replies force row level security;
create policy tenant_isolation on messaging.auto_replies
  using ((select app.is_platform()) or tenant_id = (select app.current_tenant()))
  with check ((select app.is_platform()) or tenant_id = (select app.current_tenant()));
-- Business wording: staff read it only inside a support session and never write it.
create policy support_gate on messaging.auto_replies as restrictive for all to public
  using (not (select app.is_staff()) or app.support_open(tenant_id)) with check (not (select app.is_staff()));
-- The owner and marketing lead (sms.manage) set it; other roles don't need to read it.
create policy who_sees on messaging.auto_replies as restrictive for all
  using ((select app.is_platform()) or (select app.current_role()) in ('owner', 'marketing_lead'))
  with check ((select app.is_platform()) or (select app.current_role()) in ('owner', 'marketing_lead'));
grant select, insert (tenant_id, help_text, stop_text, updated_by), update (help_text, stop_text, updated_by, updated_at)
  on messaging.auto_replies to proveandlaunch_app;

-- The super admin's switch for every business, and the platform's daily total (S-363, S-364).
create table messaging.auto_reply_settings (
  id boolean primary key default true check (id),
  enabled boolean not null default true,
  daily_cap int not null default 5000 check (daily_cap between 0 and 1000000),
  updated_by uuid,
  updated_at timestamptz not null default now()
);
insert into messaging.auto_reply_settings default values;
alter table messaging.auto_reply_settings enable row level security;
alter table messaging.auto_reply_settings force row level security;
create policy platform_only on messaging.auto_reply_settings using ((select app.is_platform())) with check ((select app.is_platform()));
grant select, update (enabled, daily_cap, updated_by, updated_at) on messaging.auto_reply_settings to proveandlaunch_app;

-- When the automatic answer went, so it goes once per stored reply and the daily caps can count.
alter table messaging.inbound_messages add column answered_at timestamptz;
create index inbound_answered on messaging.inbound_messages(tenant_id, msisdn, answered_at) where answered_at is not null;
create index inbound_answered_at on messaging.inbound_messages(answered_at) where answered_at is not null;

/*
 * The automatic answer to one stored HELP or STOP, for the gateway, at most once. p_country is the phone's country,
 * which the gateway reads from its calling code. Returns nothing when no answer is due: answers off, not HELP or
 * STOP, nobody's reply, older than 10 minutes, already answered, a partner that doesn't carry the number, a phone
 * outside the number's country or in a blocked one, a business that may not text or send from the site, a country
 * without "answer STOP and HELP" or not carrying replies to this kind of number, already answered for this phone,
 * number and word in the last day, the business's 500 a day or the platform's daily total used up. Otherwise marks
 * the reply answered and returns who it goes to, from which number, on which partner, and the text.
 */
create or replace function messaging.gw_auto_reply(p_id bigint, p_country text)
returns table (partner_id uuid, sender text, msisdn text, country text, body text)
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare i messaging.inbound_messages%rowtype; n messaging.reply_numbers%rowtype; c messaging.country_replies%rowtype;
        v_tenant uuid; v_text text;
begin
  select * into i from messaging.inbound_messages m where m.id = p_id for update;
  if not found or i.keyword is null or i.keyword not in ('help', 'stop') or i.answered_at is not null or i.partner_id is null
     or i.received_at < now() - interval '10 minutes' then return; end if;
  -- Only a reply matched to one business: the answer is in that business's words (a STOP matched to it is also
  -- recorded as that business's opt-out).
  v_tenant := i.tenant_id;
  if v_tenant is null then return; end if;
  if not coalesce((select s.enabled from messaging.auto_reply_settings s), false) then return; end if;
  select * into n from messaging.reply_numbers r where r.number = i.to_number;
  if not found or not (i.partner_id = any(n.partner_ids)) then return; end if;
  -- Only to a phone in the number's own country, and never where we don't send (S-362): a premium number abroad
  -- texting HELP must not make us pay for an answer.
  if p_country is distinct from n.country or exists (select 1 from messaging.country_blocks b where b.country = p_country) then return; end if;
  -- The business's kill switches stop answers too (S-363).
  if not identity.can_text(v_tenant) or not messaging.feature_on(v_tenant, 'web') then return; end if;
  select * into c from messaging.country_replies r where r.country = n.country;
  if not found or not c.replies or not c.stop_help then return; end if;
  -- Networks only carry replies to the kinds of number the super admin ticked for the country.
  if not ((char_length(i.to_number) <= 8 and c.shortcode) or (char_length(i.to_number) >= 9 and c.long_number)) then return; end if;
  -- One business's count and one phone's answers are checked under a lock, so two replies at once can't both pass.
  perform pg_advisory_xact_lock(hashtextextended('sms-auto-reply:' || v_tenant::text, 0));
  if exists (select 1 from messaging.inbound_messages o where o.tenant_id = v_tenant and o.msisdn = i.msisdn
               and o.to_number = i.to_number and o.keyword = i.keyword and o.answered_at > now() - interval '1 day') then return; end if;
  if (select count(*) from (select 1 from messaging.inbound_messages o where o.tenant_id = v_tenant
        and o.answered_at > now() - interval '1 day' limit 500) x) >= 500 then return; end if;
  -- The platform's daily total (S-364), counted under one lock so many businesses at once can't pass it together.
  perform pg_advisory_xact_lock(hashtextextended('sms-auto-reply:all', 0));
  if (select count(*) from messaging.inbound_messages o where o.answered_at > now() - interval '1 day')
     >= (select s.daily_cap from messaging.auto_reply_settings s) then return; end if;
  select case when i.keyword = 'help' then a.help_text else a.stop_text end into v_text
    from messaging.auto_replies a where a.tenant_id = v_tenant;
  v_text := coalesce(btrim(v_text), case when i.keyword = 'help'
    then 'Reply STOP to stop texts from this number. For anything else, contact the business that texted you.'
    else 'You''re unsubscribed and won''t get more texts from this sender.' end);
  update messaging.inbound_messages m set answered_at = now() where m.id = i.id;
  return query select i.partner_id, i.to_number, i.msisdn::text, n.country, v_text;
end $$;
revoke all on function messaging.gw_auto_reply(bigint, text) from public;
-- The gateway's grants, with the new function added, for when its role is made later.
create or replace function messaging.grant_gateway() returns boolean
language plpgsql set search_path = pg_catalog, pg_temp as $$
declare f text;
begin
  if not exists (select 1 from pg_roles where rolname = 'proveandlaunch_smsgw') then return false; end if;
  execute 'grant usage on schema messaging to proveandlaunch_smsgw';
  foreach f in array array['messaging.gw_login(text)','messaging.gw_prices()','messaging.gw_allowed_ranges()','messaging.gw_api_key(text)',
    'messaging.gw_bound(uuid)','messaging.gw_accept(text, uuid, jsonb)','messaging.gw_accepted(text, uuid, text)','messaging.gw_claim(bigint[])',
    'messaging.gw_lease()','messaging.gw_open(bigint, int, timestamptz)',
    'messaging.gw_mark(jsonb)','messaging.gw_report(uuid, text, text, text)','messaging.gw_config()',
    'messaging.gw_partner_secret(uuid)','messaging.purge_old_texts()','messaging.gw_idem_begin(uuid, text, text)','messaging.gw_idem_finish(uuid, text, int, text)',
    'messaging.gw_message(uuid, text)','messaging.gw_messages(uuid, timestamptz, text, text, int)','messaging.gw_balance(uuid)',
    'messaging.gw_key_used(uuid)','messaging.gw_webhooks_due(int, uuid[])','messaging.gw_webhook_done(bigint, boolean, text)',
    'messaging.gw_campaigns_due()','messaging.gw_campaign_take(uuid, int)','messaging.gw_campaign_mark(uuid, jsonb, text)',
    'messaging.gw_partner_status(jsonb)','messaging.gw_inbound(uuid, text, text, text, text)','messaging.gw_inbound_text(bigint, text)','messaging.gw_resend_due(int)','messaging.gw_error_meaning(text, text)','messaging.gw_tenant_plans()','messaging.gw_resend_still_due(bigint)','messaging.gw_markup_prices()',
    'messaging.gw_may_spend(uuid, bigint)', 'messaging.gw_auto_reply(bigint, text)'] loop
    execute format('grant execute on function %s to proveandlaunch_smsgw', f);
  end loop;
  return true;
end $$;
select messaging.grant_gateway();
