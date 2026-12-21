-- 0097: Resellers (BetaSMS spec, phase 3; owner 21 Dec 2026: "build everything", resellers included).
--
-- A reseller is a business that sells our SMS credits to its own customers under its own name. What this adds, all in
-- the billing schema (resellers are about who pays whom; the SMS area only shows it):
--  * billing.resellers: the super admin makes a business a reseller (or a super reseller, whose customers may
--    themselves be resellers), with a sign-up code, a most-customers limit and the most a customer may owe it.
--  * billing.reseller_customers: which business buys from which reseller. A customer joins only by signing up through
--    the reseller's link (billing.join_reseller, at sign-up, before it has bought anything), or by the super admin.
--    A reseller can never take over an existing business.
--  * Unit transfers (billing.reseller_transfer): the reseller moves credits from its own wallet to a customer's, or
--    takes back credits it gave (never more than it gave net, so it can't take credits the customer bought itself).
--    A transfer can be "on credit": the customer owes the reseller for it, up to the limit the reseller set for that
--    customer and the platform's ceiling (the spec's overdraft). The reseller marks money received to clear what's owed.
--    Both ledger lines are written together under both businesses' spend locks, so credits are never made or lost.
--  * Reseller customers buy credits from their reseller, not from the platform's top-up page, unless the reseller
--    allows it (customers_top_up). Enforced on the top-ups table itself.
--  * A monthly platform fee by traffic (spec rule XIV): the super admin sets bands (credits used by the reseller and its
--    customers in a month → fee in credits); billing.reseller_fees records each month's fee once.
--
-- Ledger: a new kind 'transfer' for unit transfers, so revenue figures (purchases) and the SMS money check (usage,
-- op sms_gateway) are unchanged.
--
-- Undo (take a backup of billing.reseller_transfers and billing.reseller_fees first if any exist; transfer lines in the
-- ledger stay, and the kind check must keep 'transfer' while they do):
--   drop policy topups_start on billing.topups; create policy topups_start on billing.topups for insert
--     with check ((select app.is_platform()) or tenant_id = (select app.current_tenant()));
--   drop function billing.can_self_topup(uuid); drop function billing.my_reseller();
--   drop function billing.my_reseller_customers(); drop function billing.join_reseller(text, text);
--   drop function billing.reseller_transfer(uuid, int, boolean, text); drop function billing.reseller_settle(uuid, int, text);
--   drop function billing.reseller_set_limit(uuid, int); drop function billing.reseller_traffic(date, date);
--   drop function billing.reseller_allow_top_up(boolean); drop function billing.reseller_code_ok(text);
--   drop table billing.reseller_fees; drop table billing.reseller_fee_tiers; drop table billing.reseller_transfers;
--   drop table billing.reseller_customers; drop table billing.resellers;

-- ---------- Ledger kind ----------

alter table billing.credit_ledger drop constraint credit_ledger_kind_check;
alter table billing.credit_ledger add constraint credit_ledger_kind_check
  check (kind in ('opening','purchase','promo','correction','refund','usage','plan','adjustment','transfer'));

-- ---------- Tables ----------

create table billing.resellers (
  tenant_id uuid primary key references identity.tenants(id),
  level text not null default 'reseller' check (level in ('reseller','super_reseller')),
  -- The name customers see for who they buy from (the business's name when it was made a reseller; the super admin
  -- can change it). Stored here so a customer's session never reads another business's tenant row.
  display_name text not null check (char_length(display_name) between 1 and 120),
  code text not null unique check (code ~ '^[A-Z0-9]{8}$'),
  max_customers int not null default 500 check (max_customers between 0 and 100000),
  -- The most any one customer may owe this reseller for credits given on credit (the platform's ceiling).
  max_owed_credits int not null default 0 check (max_owed_credits between 0 and 10000000),
  customers_top_up boolean not null default false,       -- may its customers also buy from the platform's top-up page?
  active boolean not null default true,
  created_by uuid not null,
  created_at timestamptz not null default now()
);

create table billing.reseller_customers (
  tenant_id uuid primary key references identity.tenants(id),     -- the customer business
  reseller_tenant_id uuid not null references billing.resellers(tenant_id),
  joined_at timestamptz not null default now(),
  joined_by text not null check (joined_by in ('signup','platform')),
  display_name text not null check (char_length(display_name) between 1 and 120), -- the customer's name, for the reseller's list
  given_credits bigint not null default 0 check (given_credits >= 0), -- net credits the reseller moved in (what it may take back)
  owed_credits int not null default 0 check (owed_credits >= 0),      -- given on credit and not yet paid for
  owed_limit int not null default 0 check (owed_limit >= 0),          -- the most this customer may owe (≤ the reseller's ceiling)
  check (tenant_id <> reseller_tenant_id)
);
create index reseller_customers_reseller on billing.reseller_customers(reseller_tenant_id, joined_at desc);

create table billing.reseller_transfers (
  id bigserial primary key,
  tenant_id uuid not null references billing.resellers(tenant_id),   -- the reseller (RLS key)
  customer_tenant_id uuid not null references identity.tenants(id), -- kept after the customer leaves the reseller
  credits int not null check (credits <> 0 and credits between -10000000 and 10000000), -- + to the customer, - taken back
  kind text not null check (kind in ('give','on_credit','take_back','paid')), -- paid: money received, owed goes down, no credits move
  reason text not null check (char_length(reason) between 1 and 200),
  actor_user_id uuid not null,
  created_at timestamptz not null default now()
);
create index reseller_transfers_reseller on billing.reseller_transfers(tenant_id, id desc);
create index reseller_transfers_customer on billing.reseller_transfers(customer_tenant_id, id desc);

create table billing.reseller_fee_tiers (
  id uuid primary key default gen_random_uuid(),
  up_to_credits bigint not null unique check (up_to_credits > 0),  -- credits used in the month by the reseller and its customers
  fee_credits int not null check (fee_credits between 0 and 10000000),
  created_by uuid not null,
  created_at timestamptz not null default now()
);

create table billing.reseller_fees (
  tenant_id uuid not null references billing.resellers(tenant_id),
  month date not null check (month = date_trunc('month', month)::date),
  used_credits bigint not null check (used_credits >= 0),
  fee_credits int not null check (fee_credits >= 0),
  charged_at timestamptz not null default now(),
  primary key (tenant_id, month)
);

-- ---------- Row-level security ----------

-- A reseller reads its own reseller row; a customer reads nothing here (billing.my_reseller tells it who it buys from).
alter table billing.resellers enable row level security;
alter table billing.resellers force row level security;
create policy resellers_read on billing.resellers for select using ((select app.is_platform()) or tenant_id = (select app.current_tenant()));
create policy resellers_platform on billing.resellers for all using ((select app.is_platform())) with check ((select app.is_platform()));

-- The reseller sees its customers, a customer sees its own row; only the definer functions and the platform change them.
alter table billing.reseller_customers enable row level security;
alter table billing.reseller_customers force row level security;
create policy reseller_customers_read on billing.reseller_customers for select
  using ((select app.is_platform()) or reseller_tenant_id = (select app.current_tenant()) or tenant_id = (select app.current_tenant()));
create policy reseller_customers_platform on billing.reseller_customers for all using ((select app.is_platform())) with check ((select app.is_platform()));

alter table billing.reseller_transfers enable row level security;
alter table billing.reseller_transfers force row level security;
create policy reseller_transfers_read on billing.reseller_transfers for select
  using ((select app.is_platform()) or tenant_id = (select app.current_tenant()) or customer_tenant_id = (select app.current_tenant()));

alter table billing.reseller_fees enable row level security;
alter table billing.reseller_fees force row level security;
create policy tenant_isolation on billing.reseller_fees
  using ((select app.is_platform()) or tenant_id = (select app.current_tenant()))
  with check ((select app.is_platform()));

alter table billing.reseller_fee_tiers enable row level security;
alter table billing.reseller_fee_tiers force row level security;
create policy platform_only on billing.reseller_fee_tiers using ((select app.is_platform())) with check ((select app.is_platform()));

grant select, insert, update on billing.resellers to proveandlaunch_app;
grant select, delete, update (reseller_tenant_id, owed_limit) on billing.reseller_customers to proveandlaunch_app;
grant insert (tenant_id, reseller_tenant_id, joined_by, display_name) on billing.reseller_customers to proveandlaunch_app;
grant select on billing.reseller_transfers to proveandlaunch_app;
grant select, insert, delete on billing.reseller_fee_tiers to proveandlaunch_app;
grant select, insert on billing.reseller_fees to proveandlaunch_app;

-- Reseller customers buy credits from their reseller unless it allows the platform's top-up page (checked on insert).
-- A customer the super admin put under a reseller keeps its own top-up page (it never chose the reseller), and so does
-- the customer of a reseller that was switched off (it would have no way to buy credits otherwise, S-262). Answers
-- only for the caller's own business or the platform (S-267).
create or replace function billing.can_self_topup(p_tenant uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select case when not (app.is_platform() or p_tenant = app.current_tenant()) then null else
    coalesce((select r.customers_top_up or not r.active or c.joined_by = 'platform'
                from billing.reseller_customers c join billing.resellers r on r.tenant_id = c.reseller_tenant_id
               where c.tenant_id = p_tenant), true) end
$$;
drop policy topups_start on billing.topups;
create policy topups_start on billing.topups for insert
  with check ((select app.is_platform()) or (tenant_id = (select app.current_tenant()) and billing.can_self_topup(tenant_id)));

-- ---------- Functions ----------

-- What the signed-in business is in the reseller tree: its own reseller row (if it is one) and who it buys from (if it
-- is a customer), with what it owes. Only the caller's own business; the reseller's name is the stored display name.
create or replace function billing.my_reseller()
returns table(is_reseller boolean, level text, code text, active boolean, max_customers int, max_owed_credits int, customers_top_up boolean,
              customers int, buys_from text, owed_credits int, owed_limit int, may_top_up boolean)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select r.tenant_id is not null, r.level, r.code, r.active, r.max_customers, r.max_owed_credits, r.customers_top_up,
         (select count(*)::int from billing.reseller_customers x where x.reseller_tenant_id = me.t),
         p.display_name, c.owed_credits, c.owed_limit, billing.can_self_topup(me.t)
    from (select app.current_tenant() t) me
    left join billing.resellers r on r.tenant_id = me.t
    left join billing.reseller_customers c on c.tenant_id = me.t
    left join billing.resellers p on p.tenant_id = c.reseller_tenant_id
   where me.t is not null
$$;

-- The reseller's customers with their balance and the credits they used in the last 30 days (from the ledger, which a
-- reseller session can't read for another business). Only the caller's own customers.
create or replace function billing.my_reseller_customers()
returns table(tenant_id uuid, display_name text, joined_at timestamptz, balance bigint, used_30d bigint, given_credits bigint, owed_credits int, owed_limit int)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select c.tenant_id, c.display_name, c.joined_at,
         (select coalesce(sum(l.delta), 0)::bigint from billing.credit_ledger l where l.tenant_id = c.tenant_id),
         (select coalesce(-sum(l.delta), 0)::bigint from billing.credit_ledger l where l.tenant_id = c.tenant_id and l.kind = 'usage' and l.op = 'sms_gateway' and l.created_at > now() - interval '30 days'),
         c.given_credits, c.owed_credits, c.owed_limit
    from billing.reseller_customers c
   where c.reseller_tenant_id = app.current_tenant() and app.current_tenant() is not null
   order by c.joined_at desc
$$;

-- Joins the caller's new business to a reseller by its code (sign-up only): the code must be an active reseller with
-- room, not the business itself, and the business must not have bought anything or joined anyone yet. A business that
-- is a reseller can join only a super reseller. Recorded in the reseller's audit log.
create or replace function billing.join_reseller(p_code text, p_name text) returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare me uuid := app.current_tenant(); r billing.resellers;
begin
  if me is null or p_name is null or char_length(btrim(p_name)) not between 1 and 120 then return false; end if;
  select * into r from billing.resellers where code = upper(btrim(p_code)) for update;
  if r.tenant_id is null or not r.active or r.tenant_id = me then return false; end if;
  if exists (select 1 from billing.resellers where tenant_id = me) and r.level <> 'super_reseller' then return false; end if;
  -- A reseller's own reseller can't become its customer (no loops).
  if exists (select 1 from billing.reseller_customers where tenant_id = r.tenant_id and reseller_tenant_id = me) then return false; end if;
  if exists (select 1 from billing.credit_ledger where tenant_id = me and kind in ('purchase','transfer'))
     or exists (select 1 from billing.topups where tenant_id = me) then return false; end if;
  if (select count(*) from billing.reseller_customers where reseller_tenant_id = r.tenant_id) >= r.max_customers then return false; end if;
  insert into billing.reseller_customers(tenant_id, reseller_tenant_id, joined_by, display_name) values (me, r.tenant_id, 'signup', btrim(p_name))
    on conflict do nothing;
  if not found then return false; end if;
  insert into platform.audit_log(tenant_id, actor_user_id, actor_role, action, target_type, target_id, metadata)
    values (r.tenant_id, app.current_user_id(), app.current_role(), 'reseller.customer_joined', 'business', me::text,
            jsonb_build_object('field', 'Customers', 'before', '—', 'after', btrim(p_name), 'label', 'A business signed up with your link'));
  return true;
end $$;

-- Moves units between the reseller (the caller's business) and one of its customers, under both businesses' spend
-- locks (lower id first, so two transfers can't wait on each other). Credits > 0 go to the customer from the reseller's
-- balance; on credit, the customer then owes them, within its limit. Credits < 0 take back units the reseller gave, never
-- more than it gave net and never more than the customer has. Returns the reseller's new balance.
create or replace function billing.reseller_transfer(p_customer uuid, p_credits int, p_on_credit boolean, p_reason text) returns bigint
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare me uuid := app.current_tenant(); r billing.resellers; c billing.reseller_customers; mine bigint; theirs bigint; own bigint; back bigint; k text;
begin
  if me is null or app.current_user_id() is null then raise exception 'not signed in' using errcode = '42501'; end if;
  if app.current_role() <> 'owner' then raise exception 'only the owner moves credits' using errcode = '42501'; end if;
  if p_credits = 0 or p_credits not between -10000000 and 10000000 then raise exception 'bad amount' using errcode = '22023'; end if;
  if p_reason is null or char_length(btrim(p_reason)) not between 1 and 200 then raise exception 'reason needed' using errcode = '22023'; end if;
  select * into r from billing.resellers where tenant_id = me;
  if r.tenant_id is null or not r.active then raise exception 'not a reseller' using errcode = '42501'; end if;
  perform pg_advisory_xact_lock(hashtextextended('billing.spend:' || least(me, p_customer)::text, 0));
  perform pg_advisory_xact_lock(hashtextextended('billing.spend:' || greatest(me, p_customer)::text, 0));
  select * into c from billing.reseller_customers where tenant_id = p_customer and reseller_tenant_id = me for update;
  if c.tenant_id is null then raise exception 'not your customer' using errcode = '42501'; end if;
  select coalesce(sum(delta), 0) into mine from billing.credit_ledger where tenant_id = me;
  select coalesce(sum(delta), 0) into theirs from billing.credit_ledger where tenant_id = p_customer;
  -- Credits the customer got any other way (bought, bonus, plan, refunds): these are never the reseller's to take back.
  -- Spending uses the reseller's credits first, so what is left of them is the balance above the customer's own (S-260).
  select coalesce(sum(delta), 0) into own from billing.credit_ledger where tenant_id = p_customer and kind <> 'transfer' and delta > 0;
  back := least(c.given_credits, greatest(theirs - own, 0));
  if p_credits > 0 then
    if mine < p_credits then raise exception 'not enough credits' using errcode = 'P0001', hint = mine::text; end if;
    if p_on_credit and c.owed_credits + p_credits > least(c.owed_limit, r.max_owed_credits) then
      raise exception 'over the owed limit' using errcode = 'P0001', hint = (least(c.owed_limit, r.max_owed_credits) - c.owed_credits)::text;
    end if;
    k := case when p_on_credit then 'on_credit' else 'give' end;
  else
    if -p_credits > back then
      raise exception 'more than can be taken back' using errcode = 'P0001', hint = back::text;
    end if;
    k := 'take_back';
  end if;
  insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id)
    values (me, -p_credits, case when p_credits > 0 then 'Credits moved to ' || c.display_name else 'Credits taken back from ' || c.display_name end || ' · ' || btrim(p_reason), 'transfer', app.current_user_id()),
           (p_customer, p_credits, case when p_credits > 0 then 'Credits from ' || r.display_name else 'Credits taken back by ' || r.display_name end, 'transfer', app.current_user_id());
  update billing.reseller_customers
     set given_credits = given_credits + p_credits,
         -- Taking back units given on credit clears that much of what's owed first.
         owed_credits = case when p_credits > 0 and p_on_credit then owed_credits + p_credits
                             when p_credits < 0 then greatest(owed_credits + p_credits, 0) else owed_credits end
   where tenant_id = p_customer;
  insert into billing.reseller_transfers(tenant_id, customer_tenant_id, credits, kind, reason, actor_user_id)
    values (me, p_customer, p_credits, k, btrim(p_reason), app.current_user_id());
  -- The customer's own audit log says who moved credits in or out, as the reseller's does (written by the app).
  insert into platform.audit_log(tenant_id, actor_user_id, actor_role, action, target_type, target_id, metadata)
    values (p_customer, app.current_user_id(), app.current_role(), case when p_credits > 0 then 'reseller.credits_received' else 'reseller.credits_taken_back' end,
            'business', p_customer::text,
            jsonb_build_object('field', 'Credits', 'before', theirs, 'after', theirs + p_credits, 'label',
              case when p_credits > 0 then 'Credits from ' || r.display_name else 'Credits taken back by ' || r.display_name end));
  return mine - p_credits;
end $$;

-- The reseller records money received for credits given on credit: what the customer owes goes down. No credits move.
create or replace function billing.reseller_settle(p_customer uuid, p_credits int, p_reason text) returns int
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare me uuid := app.current_tenant(); c billing.reseller_customers;
begin
  if me is null or app.current_role() <> 'owner' then raise exception 'only the owner' using errcode = '42501'; end if;
  if p_credits <= 0 or p_reason is null or char_length(btrim(p_reason)) not between 1 and 200 then raise exception 'bad input' using errcode = '22023'; end if;
  select * into c from billing.reseller_customers where tenant_id = p_customer and reseller_tenant_id = me for update;
  if c.tenant_id is null then raise exception 'not your customer' using errcode = '42501'; end if;
  if p_credits > c.owed_credits then raise exception 'more than owed' using errcode = 'P0001', hint = c.owed_credits::text; end if;
  update billing.reseller_customers set owed_credits = owed_credits - p_credits where tenant_id = p_customer;
  insert into billing.reseller_transfers(tenant_id, customer_tenant_id, credits, kind, reason, actor_user_id)
    values (me, p_customer, p_credits, 'paid', btrim(p_reason), app.current_user_id());
  -- The customer's own log shows what it owes changed (S-268); the reseller's note stays with the reseller.
  insert into platform.audit_log(tenant_id, actor_user_id, actor_role, action, target_type, target_id, metadata)
    values (p_customer, app.current_user_id(), app.current_role(), 'reseller.owed_paid', 'business', p_customer::text,
            jsonb_build_object('field', 'Owed', 'before', c.owed_credits, 'after', c.owed_credits - p_credits, 'label', 'Your reseller recorded a payment'));
  return c.owed_credits - p_credits;
end $$;

-- The reseller sets how much one customer may owe it, up to the platform's ceiling for this reseller.
create or replace function billing.reseller_set_limit(p_customer uuid, p_limit int) returns int
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare me uuid := app.current_tenant(); r billing.resellers; was int;
begin
  if me is null or app.current_role() <> 'owner' then raise exception 'only the owner' using errcode = '42501'; end if;
  select * into r from billing.resellers where tenant_id = me and active;
  if r.tenant_id is null then raise exception 'not a reseller' using errcode = '42501'; end if;
  if p_limit < 0 or p_limit > r.max_owed_credits then raise exception 'over the ceiling' using errcode = 'P0001', hint = r.max_owed_credits::text; end if;
  select owed_limit into was from billing.reseller_customers where tenant_id = p_customer and reseller_tenant_id = me for update;
  if not found then raise exception 'not your customer' using errcode = '42501'; end if;
  update billing.reseller_customers set owed_limit = p_limit where tenant_id = p_customer;
  insert into platform.audit_log(tenant_id, actor_user_id, actor_role, action, target_type, target_id, metadata)
    values (p_customer, app.current_user_id(), app.current_role(), 'reseller.owed_limit_set', 'business', p_customer::text,
            jsonb_build_object('field', 'May owe', 'before', was, 'after', p_limit, 'label', 'Your reseller changed how much you may owe'));
  return was;
end $$;

-- Whether a sign-up code belongs to an active reseller with room (sign-up turns the SMS add-on on for its customers).
-- Callable before the business exists; it says yes or no only. Codes are 8 of 32 characters, so they can't be listed.
create or replace function billing.reseller_code_ok(p_code text) returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from billing.resellers r where r.code = upper(btrim(p_code)) and r.active
                   and (select count(*) from billing.reseller_customers c where c.reseller_tenant_id = r.tenant_id) < r.max_customers)
$$;

-- The reseller chooses whether its customers may also buy credits on the platform's top-up page.
create or replace function billing.reseller_allow_top_up(p_on boolean) returns boolean
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare me uuid := app.current_tenant(); was boolean;
begin
  if me is null or app.current_role() <> 'owner' then raise exception 'only the owner' using errcode = '42501'; end if;
  select customers_top_up into was from billing.resellers where tenant_id = me for update;
  if not found then raise exception 'not a reseller' using errcode = '42501'; end if;
  update billing.resellers set customers_top_up = p_on where tenant_id = me;
  return was;
end $$;

-- Credits used (usage lines) in [from, to) by each active reseller and its customers, for the monthly traffic fee.
-- Platform or the scheduled job (system) only.
create or replace function billing.reseller_traffic(p_from date, p_to date) returns table(tenant_id uuid, used_credits bigint)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select r.tenant_id, coalesce(-sum(l.delta), 0)::bigint
    from billing.resellers r
    left join billing.credit_ledger l
      -- SMS sent through the gateway only: not other products, and not the fee line itself (S-263).
      on l.kind = 'usage' and l.op = 'sms_gateway' and l.created_at >= p_from and l.created_at < p_to
     and (l.tenant_id = r.tenant_id or l.tenant_id in (select c.tenant_id from billing.reseller_customers c where c.reseller_tenant_id = r.tenant_id))
   where r.active and (app.is_platform() or app.current_user_id() = '00000000-0000-0000-0000-000000000000'::uuid)
   group by r.tenant_id
$$;

do $$ declare f text; begin
  foreach f in array array['billing.can_self_topup(uuid)','billing.my_reseller()','billing.my_reseller_customers()','billing.join_reseller(text, text)',
                           'billing.reseller_transfer(uuid, int, boolean, text)','billing.reseller_settle(uuid, int, text)',
                           'billing.reseller_set_limit(uuid, int)','billing.reseller_allow_top_up(boolean)','billing.reseller_code_ok(text)','billing.reseller_traffic(date, date)'] loop
    execute format('revoke all on function %s from public', f);
    execute format('grant execute on function %s to proveandlaunch_app', f);
  end loop;
end $$;
