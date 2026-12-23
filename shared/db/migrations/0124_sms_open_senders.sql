-- Any sender name, no request or approval (owner, 22 Dec 2026: "people don't have to request for a sender ID
-- registration. Just open it up, let them send SMS with any sender ID that they want").
--
-- Until now a business could only send from a name the super admin had approved for it (messaging.sender_ids status
-- 'approved'), and transactional texts only from a name approved for them with documents. Now:
--  * messaging.sender_ok: any well-formed NAME (up to 11 letters, digits, spaces, '.', '&' or '-', with at least one
--    letter), on every door (screens, HTTP API, SMPP). Still refused: another business's protected name, a name that
--    only looks like one ("0fcom" for "ofcom", the same look-alike mapping as products/messaging/messaging/country-rules.ts
--    senderKey, now checked at send because there is no approval step any more), and generic or authority names
--    ("Info", "Bank", "Police", a network's name), checked at send for the same reason.
--  * Phone NUMBERS as senders (3 to 15 digits) only when they are the business's own: its reply number, or a number
--    approved for it under Sender IDs (owner's card, 22 Dec 2026, finding S-416).
--  * messaging.sender_allowed: transactional and OTP still need the super admin's switch for the business AND a name
--    approved for them with documents (owner's card, 22 Dec 2026, finding S-417). A route the super admin set to
--    'listed' still takes only the names on its list: that is how a network that only carries registered names is
--    kept working.
--  * messaging.sender_ids stays: a business can still register a name with networks through us (optional), and the
--    per-network answers (0116) keep showing there.
--
-- Networks may still drop or rewrite names they don't know; the screens say so plainly.
--
-- Numbered 0124 (0123 on main).
-- Undo: restore messaging.sender_ok and messaging.sender_allowed from 0085; drop functions messaging.sender_generic(text),
--   messaging.sender_protected(uuid, text), messaging.sender_number_mine(uuid, text), messaging.my_sender_problem(text),
--   messaging.sender_key(text).

-- The look-alike key: lower case, letters and digits only, single swaps first, then two-letter look-alikes. Singles
-- first so "BarcIays" and "Barc1ays" end up as "barclays" before "cl" becomes "d", the same as the real name (S-415).
-- Same as senderKey() in products/messaging/messaging/country-rules.ts; products/messaging/tests/messaging/open-senders.test.ts keeps them equal.
create or replace function messaging.sender_key(p_name text) returns text
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select replace(replace(replace(translate(regexp_replace(lower(p_name), '[^a-z0-9]', '', 'g'), '01i34578269', 'olleastbzgg'),
                 'rn', 'm'), 'vv', 'w'), 'cl', 'd')
$$;
revoke all on function messaging.sender_key(text) from public;
grant execute on function messaging.sender_key(text) to proveandlaunch_app;

-- Whether [p_sender] is, or only looks like, a name another business protects. Names under 4 characters only match
-- whole (S-354). Security definer: a business never reads the protected list, it only learns this one yes or no.
create or replace function messaging.sender_protected(p_tenant uuid, p_sender text) returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from messaging.protected_senders p
    where p.owner_tenant_id is distinct from p_tenant
      and (case when char_length(messaging.sender_key(p.sender_lower)) >= 4
                then strpos(messaging.sender_key(p_sender), messaging.sender_key(p.sender_lower)) > 0
                else messaging.sender_key(p_sender) = messaging.sender_key(p.sender_lower) end))
$$;
-- Not granted to the app: only the definers below call it, with the caller's own tenant, so nobody can ask on another
-- business's behalf who owns a name (S-420).
revoke all on function messaging.sender_protected(uuid, text) from public;

-- Whether the phone number [p_sender] is this business's own: a reply number set up for it, or a number approved for it
-- under Sender IDs (owner, 22 Dec 2026, S-416: names are open, numbers are not, because sending as a bank's or a
-- stranger's number is how SMS scams work). Shared platform numbers count only when approved for the business, so
-- nobody sends from a number that carries other businesses' replies (S-418). Exact digits only: another spelling of
-- a number isn't the business's own number either (S-419).
create or replace function messaging.sender_number_mine(p_tenant uuid, p_sender text) returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from messaging.reply_numbers r where r.number = p_sender and r.tenant_id = p_tenant)
      or (exists (select 1 from messaging.sender_ids s where s.tenant_id = p_tenant and s.status = 'approved' and s.sender = p_sender)
          -- ...but never a number another business holds for its replies (S-089), whatever was approved before.
          and not exists (select 1 from messaging.reply_numbers r where r.number = p_sender and r.tenant_id <> p_tenant))
$$;
revoke all on function messaging.sender_number_mine(uuid, text) from public;

-- Generic names ("Info", "Bank-Alert") and authorities' or networks' names, refused at send now that there is no
-- approval step to catch them (IND-022, S-359; Ofcom's 2026 sender ID rules). The same lists and rules as
-- genericSenderProblem() in products/messaging/messaging/country-rules.ts, after the look-alike mapping; number senders are never
-- generic. products/messaging/tests/messaging/open-senders.test.ts checks both give the same answers.
create or replace function messaging.sender_generic(p_sender text) returns boolean
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select p_sender !~ '^[0-9]+$' and (
    -- Made only of generic words, in any order and number.
    messaging.sender_key(p_sender) ~ '^(customerservlce|customercare|verlflcatlon|donotreply|govemment|securlty|payments|dellvery|helpdesk|accounts|customs|servlce|bllllng|noreply|updates|account|support|payment|alerts|pollce|secure|notlfy|refund|verlfy|update|notlce|court|admln|alert|hmrc|efcc|code|flrs|help|lnfo|bank|sms|otp|cbn|nhs|tax|ncc)*$'
    -- Long authority names anywhere in the name; short ones only as a word of their own or the whole name.
    or exists (select 1 from unnest(array['pollce','govemment','customs','court','hmrc','ncc','cbn','efcc','flrs','nhs','mtn','alrtel','glo','gmoblle']) a
      where (char_length(a) >= 4 and strpos(messaging.sender_key(p_sender), a) > 0)
         or messaging.sender_key(p_sender) = a
         or a in (select messaging.sender_key(w) from regexp_split_to_table(lower(p_sender), '[^a-z0-9]+') w where w <> '')))
$$;
revoke all on function messaging.sender_generic(text) from public;
grant execute on function messaging.sender_generic(text) to proveandlaunch_app;

-- Any well-formed name or number, unless it is (or looks like) another business's protected name, or another
-- business's reply number, or a generic or authority's name. p_country is kept so the gateway's calls don't change.
create or replace function messaging.sender_ok(p_tenant uuid, p_country text, p_sender text) returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select (coalesce(p_sender ~ '^[A-Za-z0-9 .&-]{1,11}$' and p_sender ~ '[A-Za-z]', false)
          or coalesce(p_sender ~ '^[0-9]{3,15}$', false))
  and not messaging.sender_generic(p_sender)
  and not messaging.sender_protected(p_tenant, p_sender)
  and (p_sender !~ '^[0-9]+$' or messaging.sender_number_mine(p_tenant, p_sender))
$$;
revoke all on function messaging.sender_ok(uuid, text, text) from public;

-- Transactional and OTP need the business switch and a documented name; a 'listed' route still takes only its names.
create or replace function messaging.sender_allowed(p_tenant uuid, p_country text, p_network text, p_class text, p_sender text) returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select case
    when p_class in ('transactional', 'otp') and not exists (select 1 from messaging.transactional_businesses b where b.tenant_id = p_tenant)
      then 'business_not_transactional'
    -- Kept by the owner on 22 Dec 2026 (S-417): codes and alerts only from a name approved for them with documents.
    when p_class in ('transactional', 'otp') and not exists (select 1 from messaging.sender_ids s where s.tenant_id = p_tenant
           and s.country = p_country and s.status = 'approved' and s.transactional and lower(s.sender) = lower(p_sender))
      then 'sender_not_transactional'
    when exists (select 1 from messaging.routes r where r.id = messaging.route_for_message(p_tenant, p_country, p_network, p_class)
           and r.sender_mode = 'listed'
           and not exists (select 1 from messaging.route_senders x where x.route_id = r.id and x.sender_lower = lower(p_sender)))
      then 'sender_not_on_route'
  end
$$;
revoke all on function messaging.sender_allowed(uuid, text, text, text, text) from public;

-- Why the signed-in business can't send from [p_sender], in the same order as sender_ok, or null when it can. The
-- screens use it to say what to change before anything is saved; the gateway's sender_ok is still the rule.
create or replace function messaging.my_sender_problem(p_sender text) returns text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select case
    when not (coalesce(p_sender ~ '^[A-Za-z0-9 .&-]{1,11}$' and p_sender ~ '[A-Za-z]', false) or coalesce(p_sender ~ '^[0-9]{3,15}$', false)) then 'format'
    when messaging.sender_generic(p_sender) then 'generic'
    when messaging.sender_protected(app.current_tenant(), p_sender) then 'protected'
    when p_sender ~ '^[0-9]+$' and not messaging.sender_number_mine(app.current_tenant(), p_sender) then 'number'
  end
$$;
revoke all on function messaging.my_sender_problem(text) from public;
grant execute on function messaging.my_sender_problem(text) to proveandlaunch_app;
