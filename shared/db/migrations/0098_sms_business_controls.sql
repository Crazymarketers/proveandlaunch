-- 0098: Business controls (BetaSMS spec, phase 3b; owner 21 Dec 2026: "build everything").
--
-- Four controls the spec asks for, each small, in one migration because they ship together:
--
--  1. Sign-out time you can set. identity.session_settings (one row) holds how long a signed-in person may sit idle
--     before they are signed out: one figure for businesses, one for platform staff (kept short: staff can see every
--     business), and the longest a business may choose. An owner can set their own business's figure
--     (identity.tenants.idle_minutes) up to that longest; nobody else in the business can. identity.session_lookup
--     returns the figure that applies, so the check costs no extra query. Today's 30 minutes stays the default.
--
--  2. Platform staff roles. Until now every staff account could do everything in the console. identity.staff_roles is a
--     named set of console permissions plus a level: level 1 does the work, level 2 may also be the second person on a
--     console credit (maker-checker, migration 0096). A staff account with no role (staff_role_id null) is a full
--     admin, which is what every account is today. Only a full admin makes roles or gives them, never to themselves,
--     and nobody can make a role that manages roles. session_lookup returns the role's permissions and level.
--     The app checks them in can(); the database checks role changes itself (guard trigger), but other platform tables
--     still trust any staff account, so the console's permission checks are the control there (finding S-277).
--
--  3. ID checks (KYC levels). identity.kyc_levels: the super admin names levels (0 = not checked yet), what papers each
--     needs, the most credits a business at that level may buy in 30 days, and whether it may be a reseller. A business
--     asks for a level with its papers (identity.kyc_requests + kyc_documents, files encrypted with the business's own
--     key before they reach the database); a staff member reviews and approves or refuses with a note. The level in
--     force is in identity.kyc_status (platform writes only). Level 0 starts with no limits, so nothing changes for any
--     business until the super admin sets limits. Papers of a refused or withdrawn request are deleted after 30 days.
--     A partner check (an ID-check provider) can come later behind platform/integrations.
--
--  4. Feature switches per business. messaging.business_features lists the SMS features the super admin has switched
--     off for one business (none by default): the HTTP API, SMPP, sending from the site, the address book, repeat
--     sends, scheduled sends, webhooks, report downloads and topping up. The HTTP API and SMPP are also refused by the
--     gateway's own database functions (gw_api_key, gw_login, gw_accept), so a key already in use stops at once.
--
-- Numbered 0098: 0097 (resellers) is the last in this branch. Adding nullable columns with no default is catalog-only
-- in Postgres 16 (no rewrite, no long lock).
--
-- Undo (re-run messaging.queue_webhook from 0085 too; take a backup of identity.kyc_requests and identity.kyc_documents first if any exist):
--   re-run messaging.gw_accept from 0094, messaging.gw_login and messaging.gw_api_key from 0085;
--   drop function messaging.feature_on(uuid, text); drop table messaging.business_features;
--   drop function identity.purge_kyc_documents(); drop table identity.kyc_documents; drop table identity.kyc_requests;
--   drop table identity.kyc_status; drop table identity.kyc_levels;
--   re-run identity.session_lookup from 0090;
--   drop trigger users_guard_new_staff on identity.users; drop function identity.guard_new_staff();
--   drop trigger users_guard_staff_role on identity.users; drop function identity.guard_staff_role();
--   alter table identity.users drop column staff_role_id;
--   drop trigger staff_roles_guard on identity.staff_roles; drop function identity.guard_staff_roles();
--   drop function identity.is_full_admin(); drop table identity.staff_roles;
--   drop trigger tenants_guard_idle on identity.tenants; drop function identity.guard_idle_minutes();
--   alter table identity.tenants drop column idle_minutes; drop table identity.session_settings;

-- ---------- 1. Sign-out time ----------

create table identity.session_settings (
  id int primary key default 1 check (id = 1),
  -- Minutes idle before a business person is signed out, unless their owner chose another figure.
  idle_minutes int not null default 30 check (idle_minutes between 5 and 240),
  -- Minutes idle before platform staff are signed out. Staff can open every business, so it stays at an hour or less.
  staff_idle_minutes int not null default 30 check (staff_idle_minutes between 5 and 60),
  -- The longest an owner may choose for their business.
  business_max_minutes int not null default 120 check (business_max_minutes between 5 and 480),
  updated_by uuid,
  updated_at timestamptz not null default now()
);
insert into identity.session_settings(id) values (1);
alter table identity.session_settings enable row level security;
alter table identity.session_settings force row level security;
-- Every signed-in person may read the figures (the owner's settings page shows the longest they may pick).
create policy session_settings_read on identity.session_settings for select using ((select app.has_context()));
create policy session_settings_platform on identity.session_settings for update using ((select app.is_platform())) with check ((select app.is_platform()));
grant select, update (idle_minutes, staff_idle_minutes, business_max_minutes, updated_by, updated_at) on identity.session_settings to proveandlaunch_app;

alter table identity.tenants add column idle_minutes int check (idle_minutes between 5 and 480);
comment on column identity.tenants.idle_minutes is
  'Minutes idle before this business''s people are signed out (null = the platform default). Only its owner or the platform sets it (0098).';

-- Only the business's owner (or the platform, or the system) sets the figure, and an owner only up to the longest the
-- platform allows. RLS already limits an owner to their own business; this adds the role and the ceiling.
create or replace function identity.guard_idle_minutes() returns trigger
language plpgsql set search_path = pg_catalog, public, extensions as $$
declare r text := app.current_role(); v_max int;
begin
  if new.idle_minutes is not distinct from old.idle_minutes then return new; end if;
  if app.is_platform() or r = 'system' or r is null then return new; end if;
  if r <> 'owner' then raise exception 'Only the owner can change the sign-out time' using errcode = '42501'; end if;
  select business_max_minutes into v_max from identity.session_settings;
  if new.idle_minutes is not null and new.idle_minutes > v_max then
    raise exception 'The sign-out time can be at most % minutes', v_max using errcode = '23514';
  end if;
  return new;
end $$;
create trigger tenants_guard_idle before update of idle_minutes on identity.tenants
  for each row execute function identity.guard_idle_minutes();

-- ---------- 2. Platform staff roles ----------

create table identity.staff_roles (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 2 and 60),
  -- Console permissions this role has (platform/identity/permissions.ts). platform.console is how staff open the
  -- console at all; managing staff roles is never on the list (only full admins do that).
  perms text[] not null check (perms <@ array['platform.console','business.manage_all','integrations.manage','plans.manage',
    'audit.read_all','privacy.manage','platform.research','platform.agents','platform.sms.manage','platform.security']::text[]
    and 'platform.console' = any(perms) and array_position(perms, null) is null),
  -- 1 = does the work; 2 = may also be the second person on a console credit.
  level smallint not null default 1 check (level in (1, 2)),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index staff_roles_name on identity.staff_roles(lower(name));
alter table identity.staff_roles enable row level security;
alter table identity.staff_roles force row level security;
create policy platform_only on identity.staff_roles using ((select app.is_platform())) with check ((select app.is_platform()));
grant select, insert, update, delete on identity.staff_roles to proveandlaunch_app;

alter table identity.users add column staff_role_id uuid references identity.staff_roles(id);
alter table identity.users add constraint users_staff_role_staff_only check (staff_role_id is null or role = 'super_admin');
create index users_staff_role on identity.users(staff_role_id) where staff_role_id is not null;
comment on column identity.users.staff_role_id is
  'Platform staff only: the staff role that limits this account (null = full admin). Only a full admin changes it, never their own (0098).';

-- A full admin: platform staff with no staff role. Definer so it can read the caller's own row whatever RLS says.
create or replace function identity.is_full_admin() returns boolean
language sql stable security definer set search_path = pg_catalog, public as $$
  select app.is_platform() and exists (select 1 from identity.users u
    where u.id = app.current_user_id() and u.role = 'super_admin' and u.staff_role_id is null and u.status = 'active')
$$;
revoke execute on function identity.is_full_admin() from public;
grant execute on function identity.is_full_admin() to proveandlaunch_app;

-- Roles are made, changed and removed by full admins only (or the system, for migrations and seeds).
create or replace function identity.guard_staff_roles() returns trigger
language plpgsql set search_path = pg_catalog, public as $$
begin
  if app.current_role() = 'system' or app.current_role() is null or identity.is_full_admin() then
    return case when tg_op = 'DELETE' then old else new end;
  end if;
  raise exception 'Only a full admin can change staff roles' using errcode = '42501';
end $$;
create trigger staff_roles_guard before insert or update or delete on identity.staff_roles
  for each row execute function identity.guard_staff_roles();

-- Who may give a staff member a role: a full admin, never for themselves (nobody changes their own access).
create or replace function identity.guard_staff_role() returns trigger
language plpgsql set search_path = pg_catalog, public as $$
declare r text := app.current_role();
begin
  if new.staff_role_id is not distinct from old.staff_role_id then return new; end if;
  if r = 'system' or r is null then return new; end if;
  if not identity.is_full_admin() then raise exception 'Only a full admin can give staff roles' using errcode = '42501'; end if;
  if new.id = app.current_user_id() then raise exception 'Nobody changes their own staff role' using errcode = '42501'; end if;
  return new;
end $$;
create trigger users_guard_staff_role before update of staff_role_id on identity.users
  for each row execute function identity.guard_staff_role();

-- A new staff account starts as a full admin (no role), so only a full admin may make one (finding S-273), or the
-- system (scheduled work, seeds) and the first-admin set-up (no signed-in person yet, identity.create_first_admin).
create or replace function identity.guard_new_staff() returns trigger
language plpgsql set search_path = pg_catalog, public as $$
declare r text := app.current_role();
begin
  if new.role <> 'super_admin' then return new; end if;
  if r = 'system' or r is null or app.current_user_id() = '00000000-0000-0000-0000-000000000000'::uuid or identity.is_full_admin() then return new; end if;
  raise exception 'Only a full admin can make staff accounts' using errcode = '42501';
end $$;
create trigger users_guard_new_staff before insert on identity.users
  for each row execute function identity.guard_new_staff();

-- ---------- Session lookup: sign-out time and staff role ----------

drop function identity.session_lookup(text);
create function identity.session_lookup(p_token_hash text)
returns table (session_id uuid, user_id uuid, tenant_id uuid, role text, name text, email text, mfa_passed boolean,
               expires_at timestamptz, last_seen_at timestamptz, revoked_at timestamptz, user_status text, tenant_status text, mfa_enabled boolean,
               must_change_password boolean, products jsonb, services text[],
               idle_minutes int, staff_perms text[], staff_level smallint)
language sql stable security definer set search_path = pg_catalog, public, extensions as $$
  select s.id, u.id, u.tenant_id, u.role, u.name, u.email::text, s.mfa_passed, s.expires_at, s.last_seen_at, s.revoked_at, u.status, t.status, u.mfa_enabled,
         u.must_change_password, t.products, u.services,
         -- Staff: the staff figure. Business people: their owner's choice, never above today's ceiling, else the default.
         case when u.role = 'super_admin' then ss.staff_idle_minutes
              -- (coalesce first: least() skips nulls, so least(null, max) would be the max, not the default.)
              else least(coalesce(t.idle_minutes, ss.idle_minutes), ss.business_max_minutes) end,
         sr.perms, sr.level
  from identity.sessions s join identity.users u on u.id = s.user_id left join identity.tenants t on t.id = u.tenant_id
  cross join identity.session_settings ss
  left join identity.staff_roles sr on sr.id = u.staff_role_id and u.role = 'super_admin'
  where s.token_hash = p_token_hash
$$;
revoke execute on function identity.session_lookup(text) from public;
grant execute on function identity.session_lookup(text) to proveandlaunch_app;

-- ---------- 3. ID checks (KYC levels) ----------

create table identity.kyc_levels (
  level smallint primary key check (level between 0 and 5),
  name text not null check (char_length(name) between 2 and 60),
  -- Papers a business sends to reach this level (platform/identity/kyc.ts KYC_PAPERS).
  needs text[] not null default '{}' check (needs <@ array['id_card','company_registration','utility_bill','director_id','tax_certificate']::text[]),
  -- The most SMS credits a business at this level may buy through the top-up page in 30 days. Null = no limit.
  topup_credits_30d int check (topup_credits_30d > 0),
  -- Whether a business at this level may be made a reseller.
  may_resell boolean not null default true,
  updated_by uuid,
  updated_at timestamptz not null default now()
);
-- Level 0 is where every business starts. No limits, so nothing changes until the super admin sets them.
insert into identity.kyc_levels(level, name) values (0, 'Not checked yet');
alter table identity.kyc_levels enable row level security;
alter table identity.kyc_levels force row level security;
-- Every business may read the levels (its settings page shows what each needs and allows).
create policy kyc_levels_read on identity.kyc_levels for select using ((select app.has_context()));
create policy kyc_levels_platform on identity.kyc_levels for all using ((select app.is_platform())) with check ((select app.is_platform()));
grant select, insert, update, delete on identity.kyc_levels to proveandlaunch_app;

create table identity.kyc_status (
  tenant_id uuid primary key references identity.tenants(id),
  level smallint not null references identity.kyc_levels(level),
  decided_by uuid not null,
  decided_at timestamptz not null default now()
);
alter table identity.kyc_status enable row level security;
alter table identity.kyc_status force row level security;
create policy kyc_status_read on identity.kyc_status for select using ((select app.is_platform()) or tenant_id = (select app.current_tenant()));
create policy kyc_status_platform on identity.kyc_status for all using ((select app.is_platform())) with check ((select app.is_platform()));
grant select, insert, update on identity.kyc_status to proveandlaunch_app;

create table identity.kyc_requests (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  level smallint not null references identity.kyc_levels(level) check (level > 0),
  status text not null default 'pending' check (status in ('pending','approved','refused','withdrawn')),
  note text check (char_length(note) <= 1000),
  decision_note text check (char_length(decision_note) <= 1000),
  submitted_by uuid not null,
  decided_by uuid,
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  check ((status = 'pending') = (decided_at is null)),
  -- A request is decided by a person other than the one who sent it (a staff member is never in the business anyway).
  check (decided_by is null or decided_by <> submitted_by)
);
create index kyc_requests_tenant on identity.kyc_requests(tenant_id, created_at desc);
create index kyc_requests_pending on identity.kyc_requests(created_at) where status = 'pending';
-- One request waits at a time per business.
create unique index kyc_requests_one_pending on identity.kyc_requests(tenant_id) where status = 'pending';
alter table identity.kyc_requests enable row level security;
alter table identity.kyc_requests force row level security;
create policy kyc_requests_read on identity.kyc_requests for select using ((select app.is_platform()) or tenant_id = (select app.current_tenant()));
-- A business sends a request for itself, as itself, waiting.
create policy kyc_requests_send on identity.kyc_requests for insert
  with check (tenant_id = (select app.current_tenant()) and submitted_by = (select app.current_user_id()) and status = 'pending' and decided_by is null);
-- It may withdraw its own waiting request; only the platform decides.
create policy kyc_requests_withdraw on identity.kyc_requests for update
  using (tenant_id = (select app.current_tenant()) and status = 'pending')
  with check (tenant_id = (select app.current_tenant()) and status = 'withdrawn' and decided_by is null);
create policy kyc_requests_platform on identity.kyc_requests for update using ((select app.is_platform())) with check ((select app.is_platform()));
grant select, insert on identity.kyc_requests to proveandlaunch_app;
grant update (status, decision_note, decided_by, decided_at) on identity.kyc_requests to proveandlaunch_app;

-- Outside the platform, a change to a request can only be a withdrawal stamped now (finding S-280): a business can't
-- write the staff's note or the decider, or set decided_at in the future to keep its papers from being deleted.
create or replace function identity.guard_kyc_request() returns trigger
language plpgsql set search_path = pg_catalog, public as $$
begin
  -- No context: the database owner (migrations, repairs); RLS already keeps an anonymous app context out.
  if app.is_platform() or app.current_role() = 'system' or app.current_role() is null then return new; end if;
  new.decided_at := now();
  new.decision_note := old.decision_note;
  new.decided_by := old.decided_by;
  return new;
end $$;
create trigger kyc_requests_guard before update on identity.kyc_requests
  for each row execute function identity.guard_kyc_request();

create table identity.kyc_documents (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  request_id uuid not null references identity.kyc_requests(id),
  kind text not null check (kind in ('id_card','company_registration','utility_bill','director_id','tax_certificate')),
  file_name text not null check (char_length(file_name) between 1 and 120),
  mime text not null check (mime in ('application/pdf','image/jpeg','image/png')),
  bytes int not null check (bytes between 1 and 5242880),
  -- Encrypted with the business's own key, bound to the business and this id (shared/security/crypto.ts).
  ciphertext bytea not null check (octet_length(ciphertext) <= 5242880 + 64),
  created_at timestamptz not null default now()
);
create index kyc_documents_request on identity.kyc_documents(request_id);
create index kyc_documents_tenant on identity.kyc_documents(tenant_id);
alter table identity.kyc_documents enable row level security;
alter table identity.kyc_documents force row level security;
create policy kyc_documents_read on identity.kyc_documents for select using ((select app.is_platform()) or tenant_id = (select app.current_tenant()));
-- Papers go only onto the business's own waiting request.
create policy kyc_documents_add on identity.kyc_documents for insert
  with check (tenant_id = (select app.current_tenant()) and exists (select 1 from identity.kyc_requests r
    where r.id = request_id and r.tenant_id = (select app.current_tenant()) and r.status = 'pending'));
create policy kyc_documents_purge on identity.kyc_documents for delete using ((select app.is_platform()));
grant select, insert, delete on identity.kyc_documents to proveandlaunch_app;

-- Papers of a refused or withdrawn request are kept 30 days (time to ask about the decision), then deleted: we keep
-- ID papers only as long as we need them. Approved papers stay as the proof behind the level.
create or replace function identity.purge_kyc_documents() returns int
language sql volatile security definer set search_path = pg_catalog, public as $$
  with gone as (
    delete from identity.kyc_documents d using identity.kyc_requests r
    where r.id = d.request_id and r.status in ('refused','withdrawn') and r.decided_at < now() - interval '30 days'
    returning 1)
  select count(*)::int from gone
$$;
revoke execute on function identity.purge_kyc_documents() from public;
grant execute on function identity.purge_kyc_documents() to proveandlaunch_app;

-- ---------- 4. Feature switches per business ----------

create table messaging.business_features (
  tenant_id uuid primary key references identity.tenants(id),
  -- Features switched off for this business (products/messaging/messaging/features.ts SMS_FEATURES). Empty = everything on.
  off text[] not null default '{}' check (off <@ array['api','smpp','web','address_book','repeats','scheduling','webhooks','exports','top_up']::text[]
    and array_position(off, null) is null),
  note text check (char_length(note) <= 500),
  updated_by uuid not null,
  updated_at timestamptz not null default now()
);
alter table messaging.business_features enable row level security;
alter table messaging.business_features force row level security;
-- Platform-only: the note is the staff's own (finding S-280). A business learns what is off through
-- messaging.my_features_off(), which returns the list and nothing else.
create policy business_features_platform on messaging.business_features for all using ((select app.is_platform())) with check ((select app.is_platform()));
grant select, insert, update on messaging.business_features to proveandlaunch_app;

-- Whether a feature is on for a business. Definer so the gateway's functions can ask without table rights.
create or replace function messaging.feature_on(p_tenant uuid, p_feature text) returns boolean
language sql stable security definer set search_path = pg_catalog, public as $$
  select not exists (select 1 from messaging.business_features f where f.tenant_id = p_tenant and p_feature = any(f.off))
$$;
revoke execute on function messaging.feature_on(uuid, text) from public;
grant execute on function messaging.feature_on(uuid, text) to proveandlaunch_app;

-- The features switched off for the caller's own business (empty when none), without the staff's note.
create or replace function messaging.my_features_off() returns text[]
language sql stable security definer set search_path = pg_catalog, public as $$
  select coalesce((select f.off from messaging.business_features f where f.tenant_id = app.current_tenant()), '{}')
$$;
revoke execute on function messaging.my_features_off() from public;
grant execute on function messaging.my_features_off() to proveandlaunch_app;

-- The gateway's sign-in lookups (same columns as 0085): a switched-off door answers as disabled, so the gateway
-- refuses new binds and requests.
create or replace function messaging.gw_login(p_system_id text)
returns table (login_id uuid, tenant_id uuid, password_hash text, allowed_cidrs text[], tps int, max_binds int,
               classes text[], status text, can_text boolean, senders text[])
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select l.id, l.tenant_id, l.password_hash, l.allowed_cidrs, l.tps, l.max_binds, l.classes,
         case when messaging.feature_on(l.tenant_id, 'smpp') then l.status else 'disabled' end, identity.can_text(l.tenant_id),
         coalesce((select array_agg(distinct s.sender) from messaging.sender_ids s where s.tenant_id = l.tenant_id and s.status = 'approved'), '{}')
  from messaging.smpp_logins l where l.system_id = lower(p_system_id)
$$;

create or replace function messaging.gw_api_key(p_prefix text)
returns table (key_id uuid, tenant_id uuid, secret_hash text, mode text, allowed_cidrs text[], tps int, status text, can_text boolean,
               senders text[], classes text[])
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select k.id, k.tenant_id, k.secret_hash, k.mode, k.allowed_cidrs, k.tps,
         case when messaging.feature_on(k.tenant_id, 'api') then k.status else 'disabled' end, identity.can_text(k.tenant_id),
         coalesce((select array_agg(distinct s.sender) from messaging.sender_ids s where s.tenant_id = k.tenant_id and s.status = 'approved'), '{}'),
         k.classes
  from messaging.api_keys k where k.prefix = p_prefix
$$;

-- Delivery reports to webhooks (0085's queue_webhook) with one added check: none are queued while the super admin has
-- webhooks switched off for the business, whether to its saved address or a message's own report_url.
create or replace function messaging.queue_webhook() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_url text;
begin
  if new.door <> 'http' or new.status not in ('delivered','failed','expired','rejected','unknown','cancelled')
     or new.status is not distinct from old.status then return new; end if;
  -- 0098: the super admin switched delivery report webhooks off for this business (finding S-276).
  if not messaging.feature_on(new.tenant_id, 'webhooks') then return new; end if;
  v_url := coalesce(new.report_url, (select w.url from messaging.webhook_settings w where w.tenant_id = new.tenant_id));
  if v_url is null then return new; end if;
  -- At most 10,000 reports waiting per business (finding S-064): beyond that the receiver is down or switched off,
  -- and the business still has GET /v1/messages.
  if (select count(*) from (select 1 from messaging.webhook_deliveries d where d.tenant_id = new.tenant_id
        and d.status in ('pending','sending') limit 10000) x) >= 10000 then return new; end if;
  insert into messaging.webhook_deliveries(tenant_id, message_id, url, body)
  -- event_id is inside the signed body (finding S-062): the same on every retry, so a receiver de-duplicates on it.
  values (new.tenant_id, new.id, v_url, jsonb_build_object('event', 'message.status', 'event_id', new.ref || '.' || new.status,
    'id', new.ref, 'status', new.status,
    'error_code', new.error_code, 'error_meaning', messaging.gw_error_meaning(new.error_code, new.status), 'reference', new.customer_ref, 'to', new.msisdn::text, 'parts', new.parts,
    'done_at', to_char(coalesce(new.done_at, now()) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'))::text)
  on conflict (message_id, body) do nothing;
  return new;
end $$;

-- gw_accept from 0094 with one added check (marked "0098"): a door switched off for the business refuses every batch,
-- including from a gateway that signed in before the switch.
create or replace function messaging.gw_accept(p_door text, p_cred uuid, p_items jsonb) returns jsonb
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_tenant uuid; v_classes text[]; v_status text; v_test boolean := false; v_why text;
  v_n int; v_total bigint := 0; v_parts int := 0; v_prices bigint[] := '{}'; v_price bigint;
  v_carry bigint; v_avail bigint; v_new bigint; v_ids bigint[]; v_spam bigint[];
  -- Unreachable numbers: whether this business is checked, whether skipped texts are charged, and per item why it
  -- was skipped (null = sent) and what a free skip would have cost.
  v_check boolean := false; v_charge_skipped boolean := true; v_skips text[] := '{}'; v_skip text; v_waived bigint[] := '{}';
  it jsonb; i int := 0;
begin
  if p_door = 'smpp' then
    select l.tenant_id, l.classes, l.status into v_tenant, v_classes, v_status from messaging.smpp_logins l where l.id = p_cred;
  elsif p_door = 'http' then
    select k.tenant_id, k.classes, case when k.status = 'active' then 'active' else 'off' end, k.mode = 'test'
      into v_tenant, v_classes, v_status, v_test from messaging.api_keys k where k.id = p_cred;
  elsif p_door = 'web' then
    -- A campaign's numbers: only its own class, and only while it runs (a pause or stop takes effect at once).
    select c.tenant_id, array[c.class], case when c.status = 'running' then 'active' else 'off' end
      into v_tenant, v_classes, v_status from messaging.campaigns c where c.id = p_cred;
  end if;
  if v_tenant is null or v_status <> 'active' then return jsonb_build_object('ok', false, 'code', 'no_login'); end if;
  -- 0098: the super admin switched this door off for the business (HTTP API, SMPP, or sending from the site, which
  -- also stops campaigns already running, finding S-275).
  if not messaging.feature_on(v_tenant, case p_door when 'smpp' then 'smpp' when 'http' then 'api' else 'web' end) then
    return jsonb_build_object('ok', false, 'code', 'not_allowed');
  end if;
  if not identity.can_text(v_tenant) then return jsonb_build_object('ok', false, 'code', 'not_allowed'); end if;
  if jsonb_typeof(p_items) <> 'array' then return jsonb_build_object('ok', false, 'code', 'bad_item', 'index', 0); end if;
  v_n := jsonb_array_length(p_items);
  if v_n < 1 or v_n > 1000 then return jsonb_build_object('ok', false, 'code', 'bad_item', 'index', 0); end if;

  -- Unreachable numbers: one read per call, not per item.
  select true, b.charge_skipped into v_check, v_charge_skipped from messaging.reach_businesses b where b.tenant_id = v_tenant;
  v_check := coalesce(v_check, false);
  v_charge_skipped := coalesce(v_charge_skipped, true);

  for it in select value from jsonb_array_elements(p_items) loop
    if not (it->>'class' = any(v_classes)) then return jsonb_build_object('ok', false, 'code', 'not_allowed', 'index', i); end if;
    if coalesce((it->>'parts')::int, 0) not between 1 and 10 then return jsonb_build_object('ok', false, 'code', 'bad_item', 'index', i); end if;
    -- Times (finding S-028): the message must be able to go before it expires, at most 30 days ahead, and live at most
    -- 72 hours after its release, so nothing is charged that can only expire.
    if (it->>'expires_at') is null
       or (it->>'expires_at')::timestamptz <= coalesce((it->>'release_at')::timestamptz, now())
       or coalesce((it->>'release_at')::timestamptz, now()) > now() + interval '30 days'
       or (it->>'expires_at')::timestamptz > coalesce((it->>'release_at')::timestamptz, now()) + interval '72 hours' then
      return jsonb_build_object('ok', false, 'code', 'bad_item', 'index', i);
    end if;
    if not messaging.sender_ok(v_tenant, it->>'country', it->>'sender') then
      return jsonb_build_object('ok', false, 'code', 'bad_sender', 'index', i);
    end if;
    -- Transactional only from a documented sender; a 'listed' route only from a name on its list.
    v_why := messaging.sender_allowed(v_tenant, it->>'country', it->>'network', it->>'class', it->>'sender');
    if v_why is not null then return jsonb_build_object('ok', false, 'code', v_why, 'index', i); end if;
    v_price := messaging.price_for(v_tenant, it->>'country', it->>'network', it->>'class');
    if v_price is null then return jsonb_build_object('ok', false, 'code', 'no_price', 'index', i); end if;
    v_price := v_price * (it->>'parts')::int;
    -- Every other rule still applies to a skipped number (a bad sender or no price is refused, not skipped), so a
    -- business can't use the list to learn which numbers are unreachable without a message it could really send.
    -- A spam text (0093) is never skipped: it is charged and finished as undelivered whatever the number, because
    -- the business caused it, so the free skip must not reach it.
    -- A test key never checks (S-233, see below). A business is told only "unreachable", never whether the super admin
    -- blocked the number by hand (S-238): that difference stays on the console.
    v_skip := case when v_check and not v_test and not coalesce((it->>'spam')::boolean, false)
                    and messaging.number_state((it->>'msisdn')::bigint, it->>'class') is not null then 'unreachable' end;
    v_skips := v_skips || v_skip;
    if v_skip is not null and not v_charge_skipped then
      -- Free: nothing charged, and the price it would have cost kept as the business's saving.
      v_waived := v_waived || v_price;
      v_price := 0;
    else
      v_waived := v_waived || null::bigint;
      v_parts := v_parts + (it->>'parts')::int;
    end if;
    v_prices := v_prices || v_price;
    v_total := v_total + v_price;
    i := i + 1;
  end loop;

  -- Test keys run every check, then stop: nothing saved, nothing charged. They never say whether a number is on the
  -- list (S-233): a test key costs nothing, so it would let a business read the platform's list for free. The prices
  -- they show are the prices a live send would pay.
  if v_test then
    return jsonb_build_object('ok', true, 'test', true, 'ids', '[]'::jsonb, 'prices', to_jsonb(v_prices),
                              'skipped', to_jsonb(v_skips));
  end if;

  -- One charge at a time per business: the carry row is the lock, so two batches can't both spend the last credit.
  insert into messaging.charge_carry(tenant_id) values (v_tenant) on conflict (tenant_id) do nothing;
  select ucr into v_carry from messaging.charge_carry where tenant_id = v_tenant for update;
  v_avail := billing.sms_balance_ucr(v_tenant) - v_carry;
  if v_total > v_avail then return jsonb_build_object('ok', false, 'code', 'no_credit'); end if;
  v_new := v_carry + v_total;
  perform billing.sms_charge(v_tenant, (v_new / 1000000)::int, v_parts);
  update messaging.charge_carry set ucr = v_new % 1000000, updated_at = now() where tenant_id = v_tenant;

  with src as (
    select e.value v, e.ord from jsonb_array_elements(p_items) with ordinality e(value, ord)
  ), ins as (
    insert into messaging.messages(tenant_id, ref, door, login_id, api_key_id, campaign_id, customer_ref, report_url, sender, msisdn, country, network, class,
                                   parts, encoding, status, wants_receipt, price_ucr, waived_ucr, release_at, expires_at)
    select v_tenant, v->>'ref', p_door, case when p_door = 'smpp' then p_cred end, case when p_door = 'http' then p_cred end,
           case when p_door = 'web' then p_cred end,
           nullif(v->>'customer_ref', ''), case when p_door = 'http' then nullif(v->>'report_url', '') end, v->>'sender', (v->>'msisdn')::bigint, v->>'country', v->>'network', v->>'class',
           (v->>'parts')::smallint, v->>'encoding',
           -- Held by a content rule (finding S-033): saved as held, so a restart can never send it unreviewed.
           -- A skipped number is saved as queued here and settled just below, in this same transaction.
           case when v_skips[ord] is not null then 'queued'
                when coalesce((v->>'held')::boolean, false) then 'held'
                when coalesce((v->>'release_at')::timestamptz, now()) > now() then 'scheduled' else 'queued' end,
           coalesce((v->>'receipt')::boolean, true),
           v_prices[ord], v_waived[ord], coalesce((v->>'release_at')::timestamptz, now()), (v->>'expires_at')::timestamptz
    from src order by ord
    returning id, msisdn
  )
  -- Identity values are handed out in insert order and the insert reads src in item order, so sorting the new ids
  -- gives them back in item order.
  select array_agg(id order by id) into v_ids from ins;

  insert into messaging.message_texts(message_id, tenant_id, text_enc)
  select v_ids[e.ord], v_tenant, e.value->>'text_enc'
  from jsonb_array_elements(p_items) with ordinality e(value, ord)
  where e.value ? 'text_enc';

  -- Skipped numbers end here: rejected before sending, never queued, so no gateway can claim them (gw_claim takes
  -- only queued or scheduled). An update rather than an insert as rejected, so the queue_webhook trigger sends the
  -- business its usual report. The text is kept like any other, so a skipped message can still be retried by hand.
  if array_position(v_skips, 'unreachable') is not null then
    update messaging.messages m set status = 'rejected', error_code = 'skipped:' || v_skips[x.ord], done_at = now()
      from unnest(v_ids) with ordinality x(id, ord)
     where m.id = x.id and v_skips[x.ord] is not null;
  end if;

  -- Spam words (0093, unchanged): charged like any other message, then finished at once as undelivered with the
  -- blocked-word code, in the same transaction, so nothing can ever claim and send it.
  select array_agg(v_ids[e.ord]) into v_spam
    from jsonb_array_elements(p_items) with ordinality e(value, ord)
   where coalesce((e.value->>'spam')::boolean, false);
  if v_spam is not null then
    update messaging.messages set status = 'failed', error_code = '1026', done_at = now()
     where id = any(v_spam) and tenant_id = v_tenant;
  end if;

  return jsonb_build_object('ok', true, 'ids', to_jsonb(v_ids), 'prices', to_jsonb(v_prices), 'skipped', to_jsonb(v_skips),
                            'stopped', coalesce(to_jsonb(v_spam), '[]'::jsonb));
exception
  when invalid_text_representation or numeric_value_out_of_range or check_violation or not_null_violation
       or invalid_datetime_format or datetime_field_overflow then
    return jsonb_build_object('ok', false, 'code', 'bad_item');
  when unique_violation then
    -- A ref already saved: refuse rather than save twice. When the gateway retries a save whose answer it lost, it
    -- asks gw_accepted for the first result instead of charging again (finding S-031).
    return jsonb_build_object('ok', false, 'code', 'duplicate');
end $$;
