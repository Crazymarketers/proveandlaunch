-- 0096: The wallet (BetaSMS spec, phase 2; owner 21 Dec 2026: "build everything in the document").
--
-- What this adds, all in the billing schema (billing owns money; the SMS area only shows it):
--  * Top-ups in local money through a payment partner's own hosted checkout page (Paystack or Flutterwave). We never
--    see a card number, CVV, bank PIN or one-time code: the partner's page takes them (spec items we won't build as
--    written). billing.topups keeps one row per attempt; credits are fixed when it starts and are only added after the
--    partner confirms the exact amount and currency (webhook or return page, whichever comes first, once).
--  * Promo codes (super admin): a percent or a number of bonus credits on a top-up, once per business (spec rule III),
--    with a total cap, dates, a minimum and an "apply automatically" switch (rule XII). The bonus is decided when the
--    money arrives, so two top-ups started together can't both use a once-only code.
--  * Referral codes: each business has one; a business that signs up with it earns its referrer a share of its first
--    paid top-up (super admin sets the share and a cap; 0 = off).
--  * Maker-checker crediting (spec: staff need a one-time code before crediting a client; a second admin approves
--    re-credits): billing.credit_requests holds console credits that wait for a second platform staff member.
--
-- Definer functions do the few things a business session can't (and must not) do with its own rows: look up a promo
-- without listing every code, find a referrer by code without seeing the business, claim a promo once, and pay a
-- referral reward into the referrer's wallet. Each one takes ids only and works out amounts itself.
--
-- Undo (no data outside these new objects is changed):
--   drop function billing.reward_referral(uuid, uuid); drop function billing.claim_promo(uuid, uuid, uuid, int);
--   drop function billing.promo_for(uuid, text, text, bigint, int); drop function billing.record_referral(text);
--   drop function billing.topup_tenant(text); drop function billing.my_wallet_rules();
--   drop table billing.credit_requests; drop table billing.referrals; drop table billing.referral_codes;
--   drop table billing.promo_uses; drop table billing.topups; drop table billing.promo_codes;
--   drop table billing.wallet_settings; drop function billing.guard_topup();
--   (take a backup of billing.topups and billing.promo_uses first if top-ups have been taken.)

-- ---------- Settings ----------

create table billing.wallet_settings (
  id boolean primary key default true check (id),
  min_topup_minor bigint not null default 100000 check (min_topup_minor > 0),            -- ₦1,000
  max_topup_minor bigint not null default 500000000 check (max_topup_minor >= min_topup_minor), -- ₦5,000,000
  referral_pct numeric(5,2) not null default 0 check (referral_pct between 0 and 50),     -- 0 = referrals off
  referral_cap_credits int not null default 0 check (referral_cap_credits >= 0),
  second_approval_over int not null default 50000 check (second_approval_over between 0 and 1000000), -- console credits above this need a second person
  updated_by uuid,
  updated_at timestamptz not null default now(),
  -- A referral share always has a cap, so one person can't farm rewards by topping up businesses they made (S-251).
  check (referral_pct = 0 or referral_cap_credits between 1 and 100000)
);
insert into billing.wallet_settings default values;

-- ---------- Promo codes ----------

create table billing.promo_codes (
  id uuid primary key default gen_random_uuid(),
  code text unique check (code ~ '^[A-Z0-9-]{4,24}$'),       -- null only for a promo that applies automatically
  label text not null check (char_length(label) between 1 and 80),
  kind text not null check (kind in ('percent','credits')),
  value int not null check (value > 0 and (kind <> 'percent' or value <= 100) and (kind <> 'credits' or value <= 100000)),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  min_amount_minor bigint not null default 0 check (min_amount_minor >= 0),
  max_uses int check (max_uses > 0),                           -- null = no total limit
  uses int not null default 0 check (uses >= 0),
  auto boolean not null default false,
  starts_at timestamptz not null default now(),
  ends_at timestamptz,
  active boolean not null default true,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  check (auto or code is not null),
  check (ends_at is null or ends_at > starts_at),
  check (max_uses is null or uses <= max_uses)
);

-- ---------- Top-ups ----------

create table billing.topups (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  gateway text not null check (gateway in ('paystack','flutterwave')),
  reference text not null unique check (reference ~ '^pl_[0-9a-f]{24}$'),
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  amount_minor bigint not null check (amount_minor > 0),
  credits int not null check (credits > 0),
  promo_code text check (promo_code ~ '^[A-Z0-9-]{4,24}$'),
  promo_id uuid references billing.promo_codes(id),
  bonus_credits int not null default 0 check (bonus_credits >= 0),
  status text not null default 'pending' check (status in ('pending','paid','failed','expired','mismatch')),
  provider_ref text check (char_length(provider_ref) <= 100),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  paid_at timestamptz,
  check ((status = 'paid') = (paid_at is not null))
);
create index topups_tenant on billing.topups(tenant_id, created_at desc);
create index topups_pending on billing.topups(created_at) where status = 'pending';

-- Only a top-up's outcome can change, and only forward: the amount and the credits it buys are fixed when the payment
-- page opens. A top-up marked failed or expired can still become paid (a partner can report a late bank transfer or a
-- second try on the same reference), and a paid one can only have the promo it used recorded, once. Paid and mismatch
-- are final.
create or replace function billing.guard_topup() returns trigger language plpgsql as $$
begin
  if (new.tenant_id, new.gateway, new.reference, new.currency, new.amount_minor, new.credits, new.created_by, new.created_at, new.promo_code)
     is distinct from (old.tenant_id, old.gateway, old.reference, old.currency, old.amount_minor, old.credits, old.created_by, old.created_at, old.promo_code) then
    raise exception 'only a top-up''s outcome can change' using errcode = '42501';
  end if;
  if old.status = 'paid' then
    if new.status = 'paid' and old.promo_id is null and old.bonus_credits = 0
       and (new.provider_ref, new.paid_at) is not distinct from (old.provider_ref, old.paid_at) then return new; end if;
    raise exception 'a finished top-up can''t change' using errcode = '42501';
  end if;
  if old.status = 'mismatch' then raise exception 'a finished top-up can''t change' using errcode = '42501'; end if;
  if old.status in ('failed','expired') and new.status not in ('paid', old.status) then
    raise exception 'a finished top-up can''t change' using errcode = '42501';
  end if;
  if new.status <> 'paid' and (new.promo_id is not null or new.bonus_credits <> 0) then
    raise exception 'only a paid top-up records a promo' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger guard_topup before update on billing.topups for each row execute function billing.guard_topup();

create table billing.promo_uses (
  promo_id uuid not null references billing.promo_codes(id),
  tenant_id uuid not null references identity.tenants(id),
  topup_id uuid not null unique references billing.topups(id),
  credits int not null check (credits > 0),
  created_at timestamptz not null default now(),
  primary key (promo_id, tenant_id)                            -- once per business (spec rule III)
);
create index promo_uses_tenant on billing.promo_uses(tenant_id);

-- ---------- Referrals ----------

create table billing.referral_codes (
  tenant_id uuid primary key references identity.tenants(id),
  code text not null unique check (code ~ '^[A-Z0-9]{8}$'),
  created_at timestamptz not null default now()
);

create table billing.referrals (
  tenant_id uuid primary key references identity.tenants(id),     -- the business that signed up with a code
  referrer_tenant_id uuid not null references identity.tenants(id),
  created_at timestamptz not null default now(),
  rewarded_at timestamptz,
  reward_credits int check (reward_credits >= 0),
  topup_id uuid references billing.topups(id),
  check (tenant_id <> referrer_tenant_id)
);
create index referrals_referrer on billing.referrals(referrer_tenant_id, created_at desc);

-- ---------- Console credits that wait for a second person ----------

create table billing.credit_requests (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  kind text not null check (kind in ('add','promo')),
  amount int not null check (amount between 1 and 10000000),
  reason text not null check (char_length(reason) between 3 and 300),
  why_second text not null check (why_second in ('large','again')),
  maker uuid not null,
  status text not null default 'pending' check (status in ('pending','approved','refused','cancelled')),
  checker uuid,
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  check (checker is null or checker <> maker),
  check ((status = 'pending') = (decided_at is null))
);
create index credit_requests_pending on billing.credit_requests(created_at) where status = 'pending';
create index credit_requests_tenant on billing.credit_requests(tenant_id, created_at desc);

-- ---------- Row-level security ----------

do $$ declare t text; begin
  foreach t in array array['promo_uses','referral_codes'] loop
    execute format('alter table billing.%I enable row level security', t);
    execute format('alter table billing.%I force row level security', t);
    execute format($p$create policy tenant_isolation on billing.%I
      using ((select app.is_platform()) or tenant_id = (select app.current_tenant()))
      with check ((select app.is_platform()) or tenant_id = (select app.current_tenant()))$p$, t);
  end loop;
  foreach t in array array['wallet_settings','promo_codes','credit_requests'] loop
    execute format('alter table billing.%I enable row level security', t);
    execute format('alter table billing.%I force row level security', t);
    execute format('create policy platform_only on billing.%I using ((select app.is_platform())) with check ((select app.is_platform()))', t);
  end loop;
end $$;

-- Top-ups: a business reads and starts its own; only the system (the webhook, the scheduled check, and the return
-- page, which switches to the system after checking the owner) or the platform records how one ended (S-250), so no
-- person's session can mark a top-up paid.
alter table billing.topups enable row level security;
alter table billing.topups force row level security;
create policy topups_read on billing.topups for select
  using ((select app.is_platform()) or tenant_id = (select app.current_tenant()));
create policy topups_start on billing.topups for insert
  with check ((select app.is_platform()) or tenant_id = (select app.current_tenant()));
create policy topups_settle on billing.topups for update
  using ((select app.is_platform()) or (tenant_id = (select app.current_tenant()) and (select app.current_user_id()) = '00000000-0000-0000-0000-000000000000'::uuid))
  with check ((select app.is_platform()) or (tenant_id = (select app.current_tenant()) and (select app.current_user_id()) = '00000000-0000-0000-0000-000000000000'::uuid));

-- A business sees the referral it signed up with and the ones it made. Rows are added only by billing.record_referral
-- (at sign-up, from a real code) and rewards only by billing.reward_referral, never directly by a business (S-252).
alter table billing.referrals enable row level security;
alter table billing.referrals force row level security;
create policy referrals_read on billing.referrals for select
  using ((select app.is_platform()) or tenant_id = (select app.current_tenant()) or referrer_tenant_id = (select app.current_tenant()));
create policy referrals_platform on billing.referrals for update using ((select app.is_platform())) with check ((select app.is_platform()));

grant select, update on billing.wallet_settings to proveandlaunch_app;
grant select, insert, update on billing.promo_codes to proveandlaunch_app;
grant select, insert (tenant_id, gateway, reference, currency, amount_minor, credits, promo_code, created_by) on billing.topups to proveandlaunch_app;
grant update (status, promo_id, bonus_credits, provider_ref, paid_at) on billing.topups to proveandlaunch_app;
grant select on billing.promo_uses to proveandlaunch_app;
grant select, insert (tenant_id, code) on billing.referral_codes to proveandlaunch_app;
grant select on billing.referrals to proveandlaunch_app;
grant select, insert (tenant_id, kind, amount, reason, why_second, maker) on billing.credit_requests to proveandlaunch_app;
grant update (status, checker, decided_at) on billing.credit_requests to proveandlaunch_app;

-- ---------- Functions ----------

-- The top-up limits and whether referrals pay, for the business's wallet page (the settings row is platform-only).
create or replace function billing.my_wallet_rules() returns table(min_topup_minor bigint, max_topup_minor bigint, referral_pct numeric)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select s.min_topup_minor, s.max_topup_minor, s.referral_pct from billing.wallet_settings s
   where app.current_tenant() is not null or app.is_platform()
$$;

-- Which business a top-up reference belongs to, for a partner's webhook (nobody is signed in there). The reference is
-- 96 random bits, so it can't be guessed; nothing else about the top-up is returned.
create or replace function billing.topup_tenant(p_ref text) returns uuid
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select t.tenant_id from billing.topups t where t.reference = p_ref and p_ref ~ '^pl_[0-9a-f]{24}$'
$$;

-- Records that the caller's new business signed up with a referral code (sign-up only): the code must exist and not be
-- the business's own, and the business must have no top-ups and no referral yet, so nobody can name a referrer later.
create or replace function billing.record_referral(p_code text) returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare me uuid := app.current_tenant(); r uuid;
begin
  if me is null then return false; end if;
  select tenant_id into r from billing.referral_codes where code = upper(btrim(p_code));
  if r is null or r = me then return false; end if;
  if exists (select 1 from billing.topups where tenant_id = me) then return false; end if;
  insert into billing.referrals(tenant_id, referrer_tenant_id) values (me, r) on conflict do nothing;
  return found;
end $$;

-- The best promo for one top-up: the typed code (if it can be used) or the best automatic one, whichever gives more.
-- code_ok says whether a typed code could be used, so the page can say so. Only the caller's own business, or the
-- platform. Nothing is claimed here; billing.claim_promo does that when the money arrives.
create or replace function billing.promo_for(p_tenant uuid, p_code text, p_currency text, p_amount_minor bigint, p_credits int)
returns table(promo_id uuid, bonus int, label text, code_ok boolean)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  with ok as (
    select p.*, case when p.kind = 'percent' then floor(p_credits::numeric * p.value / 100)::int else p.value end b
      from billing.promo_codes p
     where (app.is_platform() or p_tenant = app.current_tenant())
       and p.active and p.starts_at <= now() and (p.ends_at is null or p.ends_at > now())
       and p.currency = p_currency and p_amount_minor >= p.min_amount_minor
       and (p.max_uses is null or p.uses < p.max_uses)
       and not exists (select 1 from billing.promo_uses u where u.promo_id = p.id and u.tenant_id = p_tenant)
       and (p.auto or (p_code is not null and p.code = upper(btrim(p_code))))
  ), best as (select id, b, label from ok where b > 0 order by b desc, id limit 1)
  select best.id, best.b, best.label,
         (p_code is null or btrim(p_code) = '' or exists (select 1 from ok where ok.code = upper(btrim(p_code))))
    from best
  union all
  select null, 0, null, (p_code is null or btrim(p_code) = '') where not exists (select 1 from best)
$$;

-- Claims a promo for one paid top-up, once per business and within the total cap, under a row lock on the promo so
-- two payments arriving together can't both take the last use. The bonus is worked out here, not passed in.
create or replace function billing.claim_promo(p_promo uuid, p_tenant uuid, p_topup uuid, p_credits int) returns int
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare p billing.promo_codes; b int; t billing.topups;
begin
  if not (app.is_platform() or p_tenant = app.current_tenant()) then raise exception 'not your business' using errcode = '42501'; end if;
  select * into t from billing.topups where id = p_topup and tenant_id = p_tenant;
  if t.id is null or t.status <> 'paid' then return 0; end if;
  -- The money must really be in: the once-only purchase line written when the partner confirmed it (S-250).
  if not exists (select 1 from billing.credit_ledger where tenant_id = p_tenant and ref = 'topup:' || t.reference and kind = 'purchase') then return 0; end if;
  select * into p from billing.promo_codes where id = p_promo for update;
  if p.id is null or not p.active or p.starts_at > now() or (p.ends_at is not null and p.ends_at <= now())
     or p.currency <> t.currency or t.amount_minor < p.min_amount_minor or (p.max_uses is not null and p.uses >= p.max_uses)
     or (not p.auto and (t.promo_code is null or t.promo_code <> p.code)) then return 0; end if;
  b := case when p.kind = 'percent' then floor(t.credits::numeric * p.value / 100)::int else p.value end;
  if b <= 0 then return 0; end if;
  insert into billing.promo_uses(promo_id, tenant_id, topup_id, credits) values (p.id, p_tenant, p_topup, b) on conflict do nothing;
  if not found then return 0; end if;
  update billing.promo_codes set uses = uses + 1 where id = p.id;
  return b;
end $$;

-- Pays the referrer once, after the referred business's first paid top-up: share × the top-up's credits, capped, into
-- the referrer's wallet as a promo line. Amounts come from the settings and the paid top-up, never from the caller.
create or replace function billing.reward_referral(p_tenant uuid, p_topup uuid) returns int
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare r billing.referrals; t billing.topups; s billing.wallet_settings; c int;
begin
  if not (app.is_platform() or p_tenant = app.current_tenant()) then raise exception 'not your business' using errcode = '42501'; end if;
  select * into r from billing.referrals where tenant_id = p_tenant for update;
  if r.tenant_id is null or r.rewarded_at is not null then return 0; end if;
  select * into t from billing.topups where id = p_topup and tenant_id = p_tenant and status = 'paid';
  if t.id is null then return 0; end if;
  if not exists (select 1 from billing.credit_ledger where tenant_id = p_tenant and ref = 'topup:' || t.reference and kind = 'purchase') then return 0; end if;
  select * into s from billing.wallet_settings;
  if s.referral_pct <= 0 then return 0; end if;
  c := least(floor(t.credits::numeric * s.referral_pct / 100)::int, s.referral_cap_credits);
  update billing.referrals set rewarded_at = now(), reward_credits = greatest(c, 0), topup_id = t.id where tenant_id = p_tenant;
  if c <= 0 then return 0; end if;
  insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id)
    values (r.referrer_tenant_id, c, 'Referral reward: a business you referred made its first top-up', 'promo', null);
  -- Recorded in the referrer's own audit log too, so the business that receives the credits can see why.
  insert into platform.audit_log(tenant_id, actor_user_id, actor_role, action, target_type, target_id, metadata)
    values (r.referrer_tenant_id, app.current_user_id(), app.current_role(), 'wallet.referral_rewarded', 'topup', t.reference,
            jsonb_build_object('field', 'Credits', 'before', '—', 'after', '+' || c, 'label', 'Referral reward: a business you referred made its first top-up', 'referred', p_tenant));
  return c;
end $$;

do $$ declare f text; begin
  foreach f in array array['billing.my_wallet_rules()','billing.topup_tenant(text)','billing.record_referral(text)',
                           'billing.promo_for(uuid, text, text, bigint, int)','billing.claim_promo(uuid, uuid, uuid, int)','billing.reward_referral(uuid, uuid)'] loop
    execute format('revoke all on function %s from public', f);
    execute format('grant execute on function %s to proveandlaunch_app', f);
  end loop;
end $$;
