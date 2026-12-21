-- Partners that only offer an HTTP API (owner, 21 Dec 2026: "We need to get SMS through third party who provide HTTP
-- as their connection request ... when we're buying SMS from them"). partners.kind already allowed 'http' (0085);
-- this adds how to talk to one: its profile (where to post, how to sign in, which field holds what, where its message
-- id comes back, how to read its delivery reports), read by the gateway's HttpProfile and checked by the app.
--
-- Rules kept from SMPP partners: no well-known ports except 443 for HTTPS (finding S-045), TLS or a private line
-- always (S-044; for HTTP even outside production, because API keys travel in every request), and the secret stays
-- sealed with SMS_PARTNER_KEY (credentials_enc, never readable by the app).
--
-- Undo: drop trigger partners_kind_fixed on messaging.partners; drop function messaging.guard_partner_kind(); put messaging.gw_config() back from 0085 and messaging.gw_error_meaning from 0094 (create or replace); alter table messaging.partners
--   drop constraint partners_http_profile, drop constraint partners_http_secure, drop column http_profile;
--   put partners_port_check (1024 to 65535) and partners_system_id_check (15) back (after removing HTTP partners).

alter table messaging.partners add column http_profile jsonb
  check (jsonb_typeof(http_profile) = 'object' and octet_length(http_profile::text) <= 8000);
alter table messaging.partners add constraint partners_http_profile check ((kind = 'http') = (http_profile is not null));
alter table messaging.partners add constraint partners_http_secure check (kind <> 'http' or tls or private_link);
-- HTTPS partners listen on 443; still no other well-known port, and SMPP partners keep 1024 and above.
alter table messaging.partners drop constraint partners_port_check;
alter table messaging.partners add constraint partners_port_check check (port between 1024 and 65535 or (kind = 'http' and port = 443));
-- An HTTP partner's login (for Basic sign-in, or in its address) can be an account id longer than SMPP's 15.
alter table messaging.partners drop constraint partners_system_id_check;
alter table messaging.partners add constraint partners_system_id_check
  check (char_length(system_id) <= case when kind = 'http' then 100 else 15 end);

-- A partner's kind is fixed (S-348): its sealed secret is an SMPP password or an HTTP key and means nothing on the
-- other kind. The app refuses it too; this holds for any other writer.
create or replace function messaging.guard_partner_kind() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if new.kind is distinct from old.kind then
    raise exception 'a partner can''t change between SMPP and HTTP' using errcode = 'check_violation';
  end if;
  return new;
end $$;
create trigger partners_kind_fixed before update of kind on messaging.partners
  for each row execute function messaging.guard_partner_kind();

grant select (http_profile), insert (http_profile), update (http_profile) on messaging.partners to proveandlaunch_app;

-- As 0085, plus each HTTP partner's profile.
create or replace function messaging.gw_config() returns jsonb
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select jsonb_build_object(
    'routes', coalesce((select jsonb_agg(jsonb_build_object('tenant', tenant_id, 'country', country, 'network', network,
        'class', class, 'partners', partner_ids, 'weights', weights)) from messaging.routes), '[]'),
    'partners', coalesce((select jsonb_agg(jsonb_build_object('id', id, 'name', name, 'kind', kind, 'host', host, 'port', port,
        'tls', tls, 'system_id', system_id, 'binds', binds, 'tps', tps, 'window', window_size, 'currency', currency, 'status', status,
        'private_link', private_link, 'id_format', report_id_format,
        -- Only an automatically demoted partner gets the recovery trickle (S-105).
        'trickle', status = 'demoted' and not demoted_by_hand,
        'http', http_profile,
        -- Changes whenever the partner or its password changes, so the gateway reconnects with a rotated password (S-049).
        'version', (extract(epoch from updated_at) * 1000000)::bigint::text))
        from messaging.partners where status <> 'paused'), '[]'),
    'content_rules', coalesce((select jsonb_agg(jsonb_build_object('country', country, 'network', network, 'applies_to', applies_to,
        'pattern', pattern, 'action', action, 'reason', reason)) from messaging.content_rules), '[]'),
    'protected_senders', coalesce((select jsonb_agg(jsonb_build_object('sender', sender_lower, 'owner', owner_tenant_id))
        from messaging.protected_senders), '[]'),
    'partner_prices', coalesce((select jsonb_agg(jsonb_build_object('partner', partner_id, 'country', country, 'network', network,
        'class', class, 'cost', cost_milli_minor))
        from (select distinct on (partner_id, country, network, class) partner_id, country, network, class, cost_milli_minor
                from messaging.partner_prices where starts_at <= now()
               order by partner_id, country, network, class, starts_at desc) pp), '[]'))
$$;

-- As 0094, plus 1043: an HTTP partner refused one message (HttpPartnerLink.HTTP_REFUSED).
create or replace function messaging.gw_error_meaning(p_code text, p_status text) returns text
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case
    when p_code is null then case p_status
      when 'expired' then 'It wasn''t sent before its validity ran out.'
      when 'unknown' then 'The network never confirmed whether it arrived.'
      when 'failed' then 'The network couldn''t deliver it.'
      when 'rejected' then 'It was refused before sending.'
      else null end
    when p_code = 'skipped:unreachable' then 'Not sent: texts to this number haven''t arrived on several recent days, so it was skipped to save the cost.'
    when p_code = 'held_refused' then 'Our team reviewed this held message and didn''t send it.'
    when p_code = 'text_unreadable' then 'It couldn''t be sent because its stored text couldn''t be read. Contact support.'
    when p_code = 'restart' then 'Our service restarted while handing it over, so we can''t tell whether it left. It won''t be sent again.'
    when p_code = '1025' then 'The number is on the Do-Not-Disturb list, which blocks promotional texts.'
    when p_code = '1026' then 'The text or sender name matched a blocked word.'
    when p_code = '1027' then 'There weren''t enough credits to send it.'
    when p_code = '1040' then 'There is no route to this number''s country or network yet. Contact support.'
    when p_code = '1041' then 'Every route to this network was busy. Try again in a few minutes.'
    when p_code = '1042' then 'Only part of this long message went out.'
    when p_code = '1043' then 'The network refused this message. Check the number and the text, then try again.'
    when p_code in ('8', '69') then 'The network had a problem taking it. Try again later.'
    when p_code = '10' then 'The sender name was refused by the network. Check that it is registered.'
    when p_code in ('11', '73') then 'The number isn''t valid.'
    when p_code = '72' then 'The sender name isn''t in a form the network accepts.'
    when p_code in ('20', '88') then 'The network was too busy to take it. Try again in a few minutes.'
    when p_code = '98' then 'Its validity period was refused by the network.'
    when p_code = '1' then 'The message was too long for the network.'
    when p_code = 'dlr:1' then 'The number isn''t in use (usually).'
    when p_code in ('dlr:9', 'dlr:13') then 'The number is barred from receiving texts (usually).'
    when p_code = 'dlr:11' then 'This number can''t receive texts (usually).'
    when p_code = 'dlr:27' then 'The phone was off or out of coverage until the message expired (usually).'
    when p_code = 'dlr:31' then 'The phone was busy and couldn''t take it (usually).'
    when p_code = 'dlr:32' then 'The phone couldn''t take it, often because its inbox was full (usually).'
    when p_code in ('dlr:34', 'dlr:36') then 'The mobile network had a fault (usually). Try again later.'
    when p_code like 'dlr:%' then 'The network couldn''t deliver it (network code ' || substr(p_code, 5, 10) || ').'
    else 'It couldn''t be sent (code ' || left(p_code, 20) || '). Contact support if this keeps happening.'
  end
$$;

