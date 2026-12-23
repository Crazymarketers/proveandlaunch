-- Opt-outs no longer block the same 10 digits in another country.
--
-- Why: 0016 matched phone opt-outs only on SHA-256("phone:<last 10 digits>"), so a STOP from +44 20 7946 0958 also
-- blocked +1 207 946 0958, a different person in another country. Now a phone written with its + country code also
-- keeps that country calling code (for example "44"; a country prefix is not personal data), and an entry is skipped
-- only when the entry and the number being checked both have a country code and the codes differ. Everything else
-- is matched on the last 10 digits exactly as before. So the change only ever removes cross-country collisions:
--   * Every row stored before this migration has no country code, so it keeps blocking every number ending in its
--     last 10 digits (country_code null = any country). Old entries are never removed by this change.
--   * A number written without its country code (which can't be placed in a country) is checked and stored on its
--     last 10 digits against everything, as before.
--   * Different ways of writing the same number in one country ("+44 (0)20 …", "+52 1 …" and "+52 …") still match,
--     because the rule compares country codes, not whole numbers.
-- Texting someone who said STOP is worse than blocking someone by mistake, so every doubt resolves towards blocking.
--
-- hash stays the row's identity: for a phone with a country code it is SHA-256("phone:+<all digits>"), so the same
-- last 10 digits can be on the list once per country. loose_hash (last 10 digits) is what phones match on.
-- Only privacy functions read the list (the table stays platform-only under RLS); the matching rule lives in one
-- place, privacy.opted_out_subjects. platform/privacy/subject.ts makes the fingerprints; keep the two in step.
--
-- Numbered 0084: 0083 is taken by the SMS gateway pull request. Additive, and safe to apply before the code ships: the
-- 0016 functions keep their signatures and keep blocking at least as much as before.
-- Undo (run in this order, so no opt-out stops blocking; the first insert re-adds a last-10 row for every phone entry):
--   insert into privacy.opt_outs(tenant_id, kind, hash, masked, source, note, created_by, created_at)
--     select tenant_id, 'phone', loose_hash, masked, source, note, created_by, created_at from privacy.opt_outs
--     where kind = 'phone' and loose_hash <> hash on conflict (hash) do nothing;
--   drop function privacy.opted_out_subjects(text[], text[], text[]);
--   drop function privacy.record_opt_out_subject(text, text, text, text, text, text);
--   drop function privacy.staff_opt_out(text, text, text, text, text, text, text);
--   drop function privacy.put_opt_out(uuid, text, text, text, text, text, text, text, uuid);
--   re-run the 0016 definitions of privacy.opted_out and privacy.record_opt_out;
--   alter table privacy.opt_outs drop constraint opt_outs_phone_shape, drop column country_code, drop column loose_hash;

alter table privacy.opt_outs
  add column loose_hash text check (loose_hash ~ '^[0-9a-f]{64}$'),
  -- The country calling code ("1", "44", "234") when the number was written with it; null = matches every country.
  add column country_code text check (country_code ~ '^[1-9][0-9]{0,2}$');

update privacy.opt_outs set loose_hash = hash where kind = 'phone';

-- An email has neither. A phone always has its last-10 fingerprint; a last-10 row (hash = loose_hash) can't carry a
-- country code, so nobody can store a "last 10 digits" entry that is narrowed to one country.
alter table privacy.opt_outs add constraint opt_outs_phone_shape check (
  (kind = 'email' and loose_hash is null and country_code is null)
  or (kind = 'phone' and loose_hash is not null and (country_code is null or hash <> loose_hash))
);

-- Every phone check looks rows up by their last-10 fingerprint (hash already has a unique index).
create index opt_outs_loose_hash_idx on privacy.opt_outs(loose_hash) where loose_hash is not null;

-- Which subjects are on the list, by position (1-based) in the arrays. For each subject:
--   p_exact[i]: the email's fingerprint, or the phone's full-number fingerprint (null without a country code);
--   p_loose[i]: the phone's last-10 fingerprint (null for an email);
--   p_cc[i]:    the phone's country calling code (null without one).
-- A subject matches a row with the same fingerprint, or a phone row with the same last 10 digits unless both have a
-- country code and the codes differ. Any signed-in business may ask, about people it already knows; at most 500.
create or replace function privacy.opted_out_subjects(p_exact text[], p_loose text[], p_cc text[])
returns setof int language sql stable security definer set search_path = pg_catalog, public, extensions as $$
  select s.i::int from unnest(p_exact[1:500], p_loose[1:500], p_cc[1:500]) with ordinality as s(exact, loose, cc, i)
  where (app.current_tenant() is not null or app.is_platform())
    and (exists (select 1 from privacy.opt_outs o where s.exact is not null and o.hash = s.exact)
      or exists (select 1 from privacy.opt_outs o where s.loose is not null and o.loose_hash = s.loose
                   and (o.country_code is null or s.cc is null or o.country_code = s.cc))
      -- A row whose identity is this last-10 fingerprint blocks it whatever it says about countries.
      or exists (select 1 from privacy.opt_outs o where s.loose is not null and o.hash = s.loose))
$$;

-- For modules that kept only a fingerprint (hashSubject: an email, or a phone's last 10 digits), never the address.
-- A last-10 fingerprint can't be placed in a country, so it matches every phone entry ending in those digits.
create or replace function privacy.opted_out(p_hashes text[])
returns setof text language sql stable security definer set search_path = pg_catalog, public, extensions as $$
  select h from unnest(p_hashes[1:500]) h
  where (app.current_tenant() is not null or app.is_platform())
    and (exists (select 1 from privacy.opt_outs o where o.hash = h) or exists (select 1 from privacy.opt_outs o where o.loose_hash = h))
$$;

-- The one place a row is added (no grant: called by the functions below). A phone with a country code is stored by
-- its full number; without one, as a last-10 row (hash = loose, no country). Fingerprints are one-way, so the database
-- can't check that a caller's pieces belong together. When a new entry collides with an existing row that disagrees
-- about the person (another kind, other last 10 digits, another country), the existing row is widened, or a last-10
-- row is added, so nobody can pre-plant a row that later stops a real opt-out from blocking. Returns true if inserted.
create or replace function privacy.put_opt_out(p_tenant uuid, p_kind text, p_hash text, p_loose text, p_cc text, p_masked text,
  p_source text, p_note text, p_by uuid)
returns boolean language plpgsql volatile security definer set search_path = pg_catalog, public, extensions as $$
declare
  e privacy.opt_outs%rowtype;
  v_cc text := case when p_kind = 'phone' and p_hash <> p_loose then p_cc end;
  n int;
begin
  if p_kind = 'phone' and p_loose is null then raise exception 'a phone opt-out needs its last-10 fingerprint'; end if;
  if p_kind = 'email' and (p_loose is not null or p_cc is not null) then raise exception 'an email opt-out has no phone fingerprint'; end if;
  insert into privacy.opt_outs(tenant_id, kind, hash, loose_hash, country_code, masked, source, note, created_by)
  values (p_tenant, p_kind, p_hash, p_loose, v_cc, left(p_masked, 80), p_source, left(coalesce(p_note, ''), 300), p_by)
  on conflict (hash) do nothing;
  get diagnostics n = row_count;
  if n > 0 or p_kind <> 'phone' then return n > 0; end if;
  select * into e from privacy.opt_outs where hash = p_hash for update;
  if p_hash = p_loose then
    -- A last-10 entry: whatever holds this fingerprint becomes a last-10 row for every country.
    update privacy.opt_outs set kind = 'phone', loose_hash = hash, country_code = null
    where id = e.id and (kind <> 'phone' or loose_hash is distinct from hash or country_code is not null);
  elsif e.kind <> 'phone' or e.loose_hash is distinct from p_loose then
    -- Same full-number fingerprint, other last 10 digits: keep the person blocked on theirs too.
    perform privacy.put_opt_out(p_tenant, 'phone', p_loose, p_loose, null, p_masked, p_source, p_note, p_by);
  elsif e.country_code is distinct from v_cc then
    update privacy.opt_outs set country_code = null where id = e.id;
  end if;
  return false;
end $$;
revoke all on function privacy.put_opt_out(uuid, text, text, text, text, text, text, text, uuid) from public;

-- A business records an opt-out. Only ever adds; lifting an opt-out stays platform-only. Returns true when the person
-- wasn't already blocked (by the same rule a check uses); the entry is stored either way.
create or replace function privacy.record_opt_out_subject(p_kind text, p_hash text, p_loose text, p_cc text, p_masked text, p_note text)
returns boolean language plpgsql volatile security definer set search_path = pg_catalog, public, extensions as $$
declare v_known boolean;
begin
  if app.current_tenant() is null then raise exception 'record_opt_out_subject needs a business context'; end if;
  v_known := exists (select 1 from privacy.opted_out_subjects(array[case when p_kind = 'email' or p_hash <> p_loose then p_hash end], array[p_loose], array[p_cc]));
  return privacy.put_opt_out(app.current_tenant(), p_kind, p_hash, p_loose, p_cc, p_masked, 'business', p_note, app.current_user_id()) and not v_known;
end $$;

-- Platform staff add an entry from the console or when a deletion request is completed. Same rules as a business.
create or replace function privacy.staff_opt_out(p_kind text, p_hash text, p_loose text, p_cc text, p_masked text, p_source text, p_note text)
returns boolean language plpgsql volatile security definer set search_path = pg_catalog, public, extensions as $$
begin
  if not app.is_platform() then raise exception 'staff_opt_out is for platform staff only'; end if;
  if p_source not in ('console', 'deletion') then raise exception 'staff_opt_out takes console or deletion'; end if;
  return privacy.put_opt_out(null, p_kind, p_hash, p_loose, p_cc, p_masked, p_source, p_note, app.current_user_id());
end $$;

-- The 0016 function, kept for callers that send one fingerprint (the SMS gateway branch, older code): it can't tell a
-- full number from a last-10 one, so a phone is stored as a last-10 entry, which blocks as much as before.
create or replace function privacy.record_opt_out(p_kind text, p_hash text, p_masked text, p_note text)
returns boolean language plpgsql volatile security definer set search_path = pg_catalog, public, extensions as $$
begin
  if app.current_tenant() is null then raise exception 'record_opt_out needs a business context'; end if;
  return privacy.put_opt_out(app.current_tenant(), p_kind, p_hash, case when p_kind = 'phone' then p_hash end, null, p_masked, 'business', p_note, app.current_user_id());
end $$;

revoke all on function privacy.opted_out_subjects(text[], text[], text[]), privacy.record_opt_out_subject(text, text, text, text, text, text),
  privacy.staff_opt_out(text, text, text, text, text, text, text) from public;
grant execute on function privacy.opted_out_subjects(text[], text[], text[]), privacy.record_opt_out_subject(text, text, text, text, text, text),
  privacy.staff_opt_out(text, text, text, text, text, text, text) to proveandlaunch_app;
