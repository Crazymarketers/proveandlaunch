-- Airtime and bills (BetaSMS spec phase 5c; owner, 21 Dec 2026: "build everything in the document"): "buy airtime,
-- pay utility bills". A business spends its credits on airtime or a data bundle for a phone number, an electricity
-- token for a meter, or a TV subscription, through bills providers behind one contract (platform/integrations/bills.ts).
--
--  * messaging.bill_products: what can be bought (platform only; businesses read the live ones through
--    messaging.my_bill_products()). Airtime and electricity take an amount between a floor and a ceiling; a data
--    bundle or TV plan has a fixed price. Each has our fee as a percentage.
--  * messaging.bill_settings: one row, the super admin's limits: the most a business may spend on bills in a Lagos
--    day, and the amount above which a purchase needs the buyer's authenticator code.
--  * messaging.bill_orders: each purchase. Paid in credits up front by messaging.buy_bill (amount plus fee, turned
--    into credits at the published credit value, under the spend lock). Unlike texts, a purchase the provider refuses
--    or never makes is refunded in full: nothing was delivered. One whose outcome is unknown is never bought again
--    blindly; the job asks the provider, and after a day a person decides on the console.
--
-- Undo (copy bill_orders first once real purchases exist; their ledger lines stay): drop function
--   messaging.buy_bill(uuid, text, bigint, text, boolean), messaging.my_bill_products(), messaging.my_bill_limits(), messaging.bill_credits(uuid, int),
--   messaging.claim_bill_orders(int), messaging.bill_orders_to_check(int), messaging.set_bill_order(uuid, text, text, text, text, text, text),
--   messaging.resolve_bill_order(uuid, text, text), messaging.bill_orders_for_review(), messaging.bill_traffic(),
--   messaging.bill_refund(uuid, text, text);
--   drop table messaging.bill_orders, messaging.bill_businesses, messaging.bill_products, messaging.bill_settings;
--   restore messaging.business_features_off_check without 'bills' (0102's list).

create table messaging.bill_products (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('airtime', 'data', 'electricity', 'tv')),
  -- Who is paid: a network (mtn, airtel, glo, 9mobile) or a biller (an electricity company, a TV service).
  biller text not null check (biller ~ '^[a-z0-9_]{2,30}$'),
  name text not null check (char_length(name) between 1 and 80),
  -- The provider's plan code for a bundle or TV plan; null for airtime and electricity.
  code text check (code ~ '^[A-Za-z0-9._-]{1,60}$'),
  -- Money in kobo. A fixed price, or a floor and a ceiling for the amount the buyer picks.
  fixed_minor bigint check (fixed_minor > 0),
  min_minor bigint check (min_minor > 0),
  max_minor bigint check (max_minor <= 100000000),
  fee_pct numeric(5,2) not null default 0 check (fee_pct between 0 and 50),
  active boolean not null default true,
  updated_by uuid references identity.users(id),
  updated_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  check ((fixed_minor is not null and min_minor is null and max_minor is null)
      or (fixed_minor is null and min_minor is not null and max_minor is not null and min_minor <= max_minor)),
  -- A bundle or TV plan has a provider code; airtime and electricity are bought by amount.
  check ((kind in ('data', 'tv')) = (code is not null))
);
create index on messaging.bill_products(kind, biller) where active;

create table messaging.bill_settings (
  id int primary key default 1 check (id = 1),
  -- ₦50,000 a Lagos day per business, and a code above ₦10,000, until the super admin changes them.
  daily_limit_minor bigint not null default 5000000 check (daily_limit_minor between 0 and 1000000000),
  code_above_minor bigint not null default 1000000 check (code_above_minor >= 0),
  -- Only credits a business paid for, at least this many days ago, become airtime or bills (S-314): free, promo and
  -- correction credits, and card payments that can still be charged back, can't be turned into something we can't
  -- take back.
  settle_days int not null default 7 check (settle_days between 0 and 90),
  updated_by uuid references identity.users(id),
  updated_at timestamptz not null default now()
);
insert into messaging.bill_settings(id) values (1);

-- Businesses the super admin let buy airtime and bills (S-314: off unless switched on, after checking who they are).
create table messaging.bill_businesses (
  tenant_id uuid primary key references identity.tenants(id),
  note text check (char_length(note) <= 300),
  enabled_by uuid not null references identity.users(id),
  enabled_at timestamptz not null default now()
);

create table messaging.bill_orders (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  product_id uuid not null references messaging.bill_products(id),
  kind text not null,
  biller text not null,
  -- A phone number (national format) or a meter or smartcard number: digits only.
  account text not null check (account ~ '^[0-9]{6,20}$'),
  -- The name the provider gave for a meter or smartcard, so the buyer saw who they were paying.
  customer_name text check (char_length(customer_name) <= 120),
  amount_minor bigint not null check (amount_minor > 0),
  fee_minor bigint not null check (fee_minor >= 0),
  credits int not null check (credits > 0),
  status text not null default 'waiting' check (status in ('waiting', 'sending', 'checking', 'done', 'failed', 'review')),
  attempts int not null default 0,
  via text,
  provider_ref text,
  -- An electricity token or similar the provider returned: the buyer gives it to their customer.
  token text check (char_length(token) <= 100),
  refunded_credits int not null default 0,
  note text check (char_length(note) <= 300),
  created_by uuid not null references identity.users(id),
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  done_at timestamptz
);
create index on messaging.bill_orders(tenant_id, created_at desc);
create index on messaging.bill_orders(created_by);
create index on messaging.bill_orders(product_id);
create index bill_orders_open on messaging.bill_orders(status, sent_at) where status in ('waiting', 'sending', 'checking', 'review');

-- A business may buy airtime and pay bills (`bills`): one more super admin switch.
alter table messaging.business_features drop constraint business_features_off_check,
  add constraint business_features_off_check check (off <@ array['api','smpp','web','address_book','repeats','scheduling','webhooks','exports','top_up','voice','email','bills']::text[]
    and array_position(off, null) is null);

alter table messaging.bill_orders enable row level security;
alter table messaging.bill_orders force row level security;
create policy tenant_isolation on messaging.bill_orders
  using ((select app.is_platform()) or tenant_id = (select app.current_tenant()))
  with check ((select app.is_platform()) or tenant_id = (select app.current_tenant()));
-- Orders hold people's phone and meter numbers and tokens: staff only inside a support session, and never write.
-- The console reads what it needs through the counts-only and masked definers below.
create policy support_gate on messaging.bill_orders as restrictive for all to public
  using (not (select app.is_staff()) or app.support_open(tenant_id)) with check (not (select app.is_staff()));
-- Who in the business sees an order: the person who bought it and the owner and marketing lead.
create policy who_sees on messaging.bill_orders as restrictive for all
  using ((select app.is_platform()) or (select app.current_role()) in ('owner', 'marketing_lead', 'system') or created_by = (select app.current_user_id()))
  with check ((select app.is_platform()) or (select app.current_role()) in ('owner', 'marketing_lead', 'system') or created_by = (select app.current_user_id()));

do $$
declare t text;
begin
  foreach t in array array['bill_products', 'bill_settings', 'bill_businesses'] loop
    execute format('alter table messaging.%I enable row level security', t);
    execute format('alter table messaging.%I force row level security', t);
    execute format('create policy platform_only on messaging.%I using ((select app.is_platform())) with check ((select app.is_platform()))', t);
  end loop;
end $$;

grant select, insert (kind, biller, name, code, fixed_minor, min_minor, max_minor, fee_pct, active, updated_by),
  update (name, fixed_minor, min_minor, max_minor, fee_pct, active, updated_by, updated_at) on messaging.bill_products to proveandlaunch_app;
grant select, update (daily_limit_minor, code_above_minor, settle_days, updated_by, updated_at) on messaging.bill_settings to proveandlaunch_app;
grant select, insert (tenant_id, note, enabled_by), delete on messaging.bill_businesses to proveandlaunch_app;
-- Orders are only made by buy_bill (which charges) and moved by the job and console definers: the app reads them,
-- never the provider or its reference (console only).
grant select (id, tenant_id, product_id, kind, biller, account, customer_name, amount_minor, fee_minor, credits, status, token,
  refunded_credits, note, created_by, created_at, done_at) on messaging.bill_orders to proveandlaunch_app;

-- The products a business can buy now.
create or replace function messaging.my_bill_products()
returns table (id uuid, kind text, biller text, name text, fixed_minor bigint, min_minor bigint, max_minor bigint, fee_pct numeric)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select p.id, p.kind, p.biller, p.name, p.fixed_minor, p.min_minor, p.max_minor, p.fee_pct from messaging.bill_products p
   where p.active and (app.current_tenant() is not null or app.is_platform()) order by p.kind, p.biller, coalesce(p.fixed_minor, p.min_minor), p.name
$$;

-- Credits a business may turn into airtime and bills (S-314): what it paid for at least `settle_days` ago, less what
-- bills already took (net of refunds), never more than its balance. No grant: only the definers here call it.
create or replace function messaging.bill_credits(p_tenant uuid, p_settle_days int) returns bigint
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select greatest(0, least(
    coalesce((select sum(delta) from billing.credit_ledger where tenant_id = p_tenant and kind = 'purchase' and delta > 0 and created_at < now() - make_interval(days => p_settle_days)), 0)
      + coalesce((select sum(delta) from billing.credit_ledger where tenant_id = p_tenant and op = 'sms_bills'), 0),
    coalesce((select sum(delta) from billing.credit_ledger where tenant_id = p_tenant), 0)))::bigint
$$;
revoke all on function messaging.bill_credits(uuid, int) from public;

-- The business's limits and what it has spent on bills today (Lagos day), so the page can say how much is left.
create or replace function messaging.my_bill_limits() returns table (daily_limit_minor bigint, code_above_minor bigint, spent_today_minor bigint, enabled boolean, usable_credits bigint)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select s.daily_limit_minor, s.code_above_minor,
    coalesce((select sum(o.amount_minor) from messaging.bill_orders o where o.tenant_id = app.current_tenant() and o.refunded_credits = 0 and o.status <> 'failed'
      and o.created_at >= (date_trunc('day', now() at time zone 'Africa/Lagos') at time zone 'Africa/Lagos')), 0)::bigint,
    exists (select 1 from messaging.bill_businesses b where b.tenant_id = app.current_tenant()),
    messaging.bill_credits(app.current_tenant(), s.settle_days)
    from messaging.bill_settings s where s.id = 1 and app.current_tenant() is not null
$$;
revoke all on function messaging.my_bill_products(), messaging.my_bill_limits() from public;
grant execute on function messaging.my_bill_products(), messaging.my_bill_limits() to proveandlaunch_app;

-- Buys one product and charges for it in one step: the amount (the fixed price, or the buyer's within the product's
-- floor and ceiling) plus our fee, turned into whole credits (rounded up) at the published naira credit value, under
-- the business's spend lock (finding S-025). Only the owner buys (it spends the business's money outside SMS, and an
-- SMS allowance doesn't cover it: S-315), only for a business the super admin switched on, only from credits paid
-- for and settled (S-314). Today's total, not each purchase, decides whether the buyer's authenticator code was
-- needed (S-318): p_code_ok says the app checked a code just now. Refuses a product that is off, an amount outside
-- its range, a day over the limit, or too few credits. Returns the order and the credits charged.
create or replace function messaging.buy_bill(p_product uuid, p_account text, p_amount bigint, p_customer text, p_code_ok boolean)
returns table (order_id uuid, credits int)
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare p messaging.bill_products; st messaging.bill_settings; v_tenant uuid := app.current_tenant(); v_amount bigint; v_fee bigint; v_credits int;
  v_value numeric; v_currency text; v_spent bigint; v_balance bigint; v_id uuid;
begin
  if v_tenant is null or app.is_platform() or app.current_role() is distinct from 'owner' then
    raise exception 'only the owner buys airtime and bills' using errcode = 'insufficient_privilege';
  end if;
  if not identity.can_text(v_tenant) or not messaging.feature_on(v_tenant, 'web') or not messaging.feature_on(v_tenant, 'bills')
     or not exists (select 1 from messaging.bill_businesses b where b.tenant_id = v_tenant) then
    raise exception 'bills are off for this business' using errcode = 'insufficient_privilege';
  end if;
  if p_account !~ '^[0-9]{6,20}$' then raise exception 'bad account number' using errcode = 'check_violation'; end if;
  select * into p from messaging.bill_products where id = p_product and active;
  if p.id is null then raise exception 'product not available' using errcode = 'check_violation'; end if;
  v_amount := coalesce(p.fixed_minor, p_amount);
  if v_amount is null or (p.fixed_minor is null and (v_amount < p.min_minor or v_amount > p.max_minor)) then
    raise exception 'amount out of range' using errcode = 'check_violation';
  end if;
  v_fee := ceil(v_amount * p.fee_pct / 100.0)::bigint;
  select v.currency, v.minor_per_credit into v_currency, v_value from messaging.credit_value v;
  -- Bills are paid in naira: without a naira credit value there is no honest number of credits to charge.
  if v_currency is distinct from 'NGN' then raise exception 'no naira credit value' using errcode = 'check_violation'; end if;
  v_credits := ceil((v_amount + v_fee) / v_value)::int;
  perform pg_advisory_xact_lock(hashtextextended('billing.spend:' || v_tenant::text, 0));
  -- The day's limit and the code are decided under the same lock, so purchases made at once or split into small
  -- ones are counted together.
  select * into st from messaging.bill_settings s where s.id = 1;
  select coalesce(sum(o.amount_minor), 0) into v_spent from messaging.bill_orders o where o.tenant_id = v_tenant and o.refunded_credits = 0 and o.status <> 'failed'
     and o.created_at >= (date_trunc('day', now() at time zone 'Africa/Lagos') at time zone 'Africa/Lagos');
  if v_spent + v_amount > st.daily_limit_minor then raise exception 'over the daily bills limit' using errcode = 'check_violation'; end if;
  if v_spent + v_amount > st.code_above_minor and not coalesce(p_code_ok, false) then raise exception 'code needed' using errcode = 'check_violation'; end if;
  select coalesce(sum(delta), 0) into v_balance from billing.credit_ledger where tenant_id = v_tenant;
  if v_balance < v_credits then raise exception 'not enough credits: need %, have %', v_credits, v_balance using errcode = 'check_violation'; end if;
  if messaging.bill_credits(v_tenant, st.settle_days) < v_credits then raise exception 'credits not settled' using errcode = 'check_violation'; end if;
  insert into messaging.bill_orders(tenant_id, product_id, kind, biller, account, customer_name, amount_minor, fee_minor, credits, created_by)
  values (v_tenant, p.id, p.kind, p.biller, p_account, nullif(left(btrim(coalesce(p_customer, '')), 120), ''), v_amount, v_fee, v_credits, app.current_user_id())
  returning id into v_id;
  -- No phone or meter number in the ledger: the order holds it, behind its own row-level security.
  insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id, op, units)
  values (v_tenant, -v_credits, format('%s, ₦%s', initcap(p.kind), to_char(v_amount / 100.0, 'FM999,999,990.00')), 'usage', app.current_user_id(), 'sms_bills', 1);
  return query select v_id, v_credits;
end $$;
revoke all on function messaging.buy_bill(uuid, text, bigint, text, boolean) from public;
grant execute on function messaging.buy_bill(uuid, text, bigint, text, boolean) to proveandlaunch_app;

-- Ends an order failed and gives its credits back, once, only from the state the caller saw (no grant: only the
-- definers below call it).
create or replace function messaging.bill_refund(p_id uuid, p_expect text, p_note text) returns boolean
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare o messaging.bill_orders;
begin
  select * into o from messaging.bill_orders where id = p_id for update;
  if o.id is null or o.status is distinct from p_expect or o.status in ('done', 'failed') then return false; end if;
  update messaging.bill_orders set status = 'failed', done_at = now(), refunded_credits = o.credits, note = coalesce(left(p_note, 300), note) where id = o.id;
  insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id, op)
  values (o.tenant_id, o.credits, format('%s not delivered, credits returned', initcap(o.kind)), 'refund', app.current_user_id(), 'sms_bills');
  return true;
end $$;
revoke all on function messaging.bill_refund(uuid, text, text) from public;

-- The scheduled job's steps (platform system context only):
--  claim_bill_orders: up to N waiting orders to buy now. An order still waiting after a day is refunded only if no
--    provider was ever asked (S-319); otherwise it is checked. One claimed but never answered is moved to checking.
--  bill_orders_to_check: orders whose outcome is unknown, to ask their provider about; after a day they go to review.
--  set_bill_order: records what the provider said, only if the order is still in the state the job saw (S-316).
-- Each order is pinned to one provider (`via`, recorded before the first purchase call) and never bought from
-- another, so a late delivery by the first can't add to one by a second (S-316).
create or replace function messaging.claim_bill_orders(p_limit int)
returns table (id uuid, tenant_id uuid, kind text, biller text, code text, account text, amount_minor bigint, via text, attempts int)
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare r record;
begin
  if not (app.is_platform() and app.current_user_id() = '00000000-0000-0000-0000-000000000000'::uuid) then
    raise exception 'only the scheduled job buys bills' using errcode = 'insufficient_privilege';
  end if;
  for r in select o.id oid, o.via ovia from messaging.bill_orders o where o.status = 'waiting' and o.created_at < now() - interval '1 day' loop
    if r.ovia is null then perform messaging.bill_refund(r.oid, 'waiting', 'Not bought within a day');
    else update messaging.bill_orders x set status = 'checking' where x.id = r.oid and x.status = 'waiting'; end if;
  end loop;
  -- A provider call that never came back (the job stopped mid-call) may still have been made: ask, never re-buy.
  update messaging.bill_orders o set status = 'checking' where o.status = 'sending' and o.sent_at < now() - interval '15 minutes';
  return query with pick as (
      select o.id from messaging.bill_orders o
       where o.status = 'waiting' and identity.can_text(o.tenant_id) and messaging.feature_on(o.tenant_id, 'bills')
         and exists (select 1 from messaging.bill_businesses b where b.tenant_id = o.tenant_id)
       order by o.created_at limit least(greatest(p_limit, 1), 100))
    update messaging.bill_orders o set status = 'sending', sent_at = now(), attempts = o.attempts + 1
      from pick, messaging.bill_products p where o.id = pick.id and p.id = o.product_id and o.status = 'waiting'
    returning o.id, o.tenant_id, o.kind, o.biller, p.code, o.account, o.amount_minor, o.via, o.attempts;
end $$;

create or replace function messaging.bill_orders_to_check(p_limit int)
returns table (id uuid, tenant_id uuid, via text, attempts int, sent_at timestamptz)
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
begin
  if not (app.is_platform() and app.current_user_id() = '00000000-0000-0000-0000-000000000000'::uuid) then
    raise exception 'only the scheduled job checks bills' using errcode = 'insufficient_privilege';
  end if;
  -- After a day of not knowing, a person decides (the provider's own records, then the console).
  update messaging.bill_orders o set status = 'review' where o.status = 'checking' and o.sent_at < now() - interval '1 day';
  return query select o.id, o.tenant_id, o.via, o.attempts, o.sent_at from messaging.bill_orders o
    where o.status = 'checking' order by o.sent_at limit least(greatest(p_limit, 1), 100);
end $$;

-- p_expect is the state the job read the order in; nothing changes unless it still is. 'sending' with a provider
-- pins an order to that provider (once) before the purchase call.
create or replace function messaging.set_bill_order(p_id uuid, p_expect text, p_status text, p_via text, p_ref text, p_token text, p_note text) returns boolean
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare n int;
begin
  if not (app.is_platform() and app.current_user_id() = '00000000-0000-0000-0000-000000000000'::uuid) then
    raise exception 'only the scheduled job records bills' using errcode = 'insufficient_privilege';
  end if;
  if p_expect not in ('sending', 'checking') then raise exception 'bad expected status %', p_expect; end if;
  if p_status = 'failed' then return messaging.bill_refund(p_id, p_expect, p_note); end if;
  if p_status = 'sending' then
    update messaging.bill_orders set via = p_via where id = p_id and status = 'sending' and p_expect = 'sending' and via is null;
    get diagnostics n = row_count; return n > 0;
  end if;
  if p_status not in ('waiting', 'checking', 'done') then raise exception 'bad status %', p_status; end if;
  update messaging.bill_orders set status = p_status, provider_ref = coalesce(p_ref, provider_ref),
    token = coalesce(left(p_token, 100), token), note = coalesce(left(p_note, 300), note),
    done_at = case when p_status = 'done' then now() else done_at end
   where id = p_id and status = p_expect;
  get diagnostics n = row_count; return n > 0;
end $$;

-- The console's decision on an order in review (platform staff, never the job; only once the job has stopped asking,
-- so it can't race the job: S-320): delivered, or not delivered and refunded.
create or replace function messaging.resolve_bill_order(p_id uuid, p_outcome text, p_note text) returns void
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare v_status text;
begin
  if not app.is_platform() or app.current_user_id() = '00000000-0000-0000-0000-000000000000'::uuid then
    raise exception 'only platform staff decide a bill order' using errcode = 'insufficient_privilege';
  end if;
  select status into v_status from messaging.bill_orders where id = p_id for update;
  if v_status is distinct from 'review' then raise exception 'order not waiting for a decision' using errcode = 'check_violation'; end if;
  if p_outcome = 'failed' then perform messaging.bill_refund(p_id, 'review', p_note);
  elsif p_outcome = 'done' then update messaging.bill_orders set status = 'done', done_at = now(), note = left(p_note, 300) where id = p_id;
  else raise exception 'bad outcome %', p_outcome; end if;
end $$;

-- Orders waiting for a person, for the console: no full phone or meter number (the last four digits are enough to
-- match the provider's records with our order id and their reference).
create or replace function messaging.bill_orders_for_review()
returns table (id uuid, tenant_id uuid, kind text, biller text, account_end text, amount_minor bigint, credits int, status text,
  via text, provider_ref text, attempts int, created_at timestamptz, sent_at timestamptz)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select o.id, o.tenant_id, o.kind, o.biller, right(o.account, 4), o.amount_minor, o.credits, o.status, o.via, o.provider_ref, o.attempts, o.created_at, o.sent_at
    from messaging.bill_orders o where app.is_platform() and o.status in ('review', 'checking') order by o.created_at limit 200
$$;

-- Bills for the console: per business, the last 30 days' orders, amount bought, credits and failures. Counts only.
create or replace function messaging.bill_traffic()
returns table (tenant_id uuid, orders bigint, delivered_minor bigint, credits bigint, failed bigint)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select o.tenant_id, count(*), coalesce(sum(o.amount_minor) filter (where o.status = 'done'), 0)::bigint,
    coalesce(sum(o.credits - o.refunded_credits), 0)::bigint, count(*) filter (where o.status = 'failed')
    from messaging.bill_orders o where app.is_platform() and o.created_at > now() - interval '30 days'
   group by o.tenant_id order by 3 desc limit 200
$$;

revoke all on function messaging.claim_bill_orders(int), messaging.bill_orders_to_check(int), messaging.set_bill_order(uuid, text, text, text, text, text, text),
  messaging.resolve_bill_order(uuid, text, text), messaging.bill_orders_for_review(), messaging.bill_traffic() from public;
grant execute on function messaging.claim_bill_orders(int), messaging.bill_orders_to_check(int), messaging.set_bill_order(uuid, text, text, text, text, text, text),
  messaging.resolve_bill_order(uuid, text, text), messaging.bill_orders_for_review(), messaging.bill_traffic() to proveandlaunch_app;
