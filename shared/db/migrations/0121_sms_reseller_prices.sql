-- Reseller price plans and branding (finding IND-024 G13, docs/industry/sms/RULES.md; decision 0003).
--
-- Until now a reseller could only move our credits to its customers, and each customer paid the platform's own price
-- for its texts. White-label SMS panels let a reseller set each customer's price per network and keep the difference,
-- and show the reseller's name and look to its customers. This adds:
--
--  * messaging.reseller_prices: the reseller's markup per country and network (a percentage, a fixed amount, or both)
--    on top of what it pays itself, for all its customers or for one. Only the reseller's owner writes them, only for
--    its own customers (row-level security plus billing.my_customer). At most 200 lines per reseller.
--  * Prices: messaging.price_for gains a level after the business's own price (which the super admin sets and which
--    still wins): a reseller customer with a matching markup pays the reseller's own price for that text plus the
--    markup. The reseller's own price is found the same way, so a super reseller's markup on its reseller flows down.
--    Nested at most three levels deep. A customer with no markup line pays exactly what it paid before.
--  * Earnings: when a customer's texts are saved, a trigger on messaging.messages notes the difference between what the
--    customer paid and what its reseller would have paid, per reseller per day (messaging.reseller_earnings), in the
--    same transaction as the charge, so the two can never disagree. Each level of the tree earns its own difference.
--    Every run of the scheduled job pays each reseller its whole credits earned so far (ledger kind 'earning'; the
--    part of a credit left over carries to the next run). No refund hold: the owner chose instant access (S-398). The SMS money check and revenue figures are unchanged:
--    customers' usage lines stay what they were, and earnings are their own kind.
--  * The gateway's early price check and cost estimate learn the same level (gw_reseller_prices), so the API's
--    estimate matches what gw_accept charges.
--  * Branding: a reseller's support email and phone (billing.resellers), shown to its customers, and
--    business.my_reseller_brand(), which lets a customer's SMS area wear its reseller's branded-app name, logo and
--    colours when the customer hasn't branded its own app.
--
-- Numbered 0121 (0120 number lookups).
-- Undo (back up messaging.reseller_earnings and messaging.reseller_paid first; 'earning' ledger lines stay, so the kind
-- check must keep 'earning' while any exist):
--   drop trigger messages_reseller_earnings on messaging.messages; drop function messaging.note_reseller_earnings();
--   drop function messaging.pay_reseller_earnings(); drop function messaging.gw_reseller_prices();
--   drop function messaging.reseller_priced(uuid, text, text, text, int); drop function messaging.reseller_level(uuid, text, text, text, int);
--   put messaging.price_for back from 0085; drop function messaging.price_at(uuid, text, text, text, int);
--   drop function messaging.own_price(uuid, text, text, text);
--   drop table messaging.reseller_paid, messaging.reseller_earnings, messaging.reseller_prices;
--   drop function messaging.guard_reseller_price(); drop function business.my_reseller_brand();
--   drop function billing.reseller_earning(uuid, int); drop function billing.reseller_set_contact(text, text);
--   drop function billing.my_customer(uuid); drop function billing.reseller_of(uuid); drop function billing.reseller_pairs();
--   drop trigger reseller_customers_tree on billing.reseller_customers; drop function billing.guard_reseller_tree();
--   put billing.my_reseller() back from 0097; alter table billing.resellers drop column support_email, drop column support_phone;
--   put messaging.grant_gateway() back from 0120.

-- ---------- Billing: who a business buys from, contact details, the earnings line ----------

alter table billing.credit_ledger drop constraint credit_ledger_kind_check;
alter table billing.credit_ledger add constraint credit_ledger_kind_check
  check (kind in ('opening','purchase','promo','correction','refund','usage','plan','adjustment','transfer','earning'));

-- How customers reach their reseller (spec: the reseller's own name and support). Set by the reseller's owner.
alter table billing.resellers add column support_email text
  check (support_email is null or (char_length(support_email) <= 200 and support_email ~ '^[^@[:space:]<>]+@[^@[:space:]<>]+\.[^@[:space:]<>]+$'));
alter table billing.resellers add column support_phone text
  check (support_phone is null or support_phone ~ '^\+?[0-9][0-9 ]{5,19}$');

-- The active reseller a business buys from, or null. For the definer functions below only (not granted to the app), so
-- no session can ask about another business.
create or replace function billing.reseller_of(p_tenant uuid) returns uuid
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select c.reseller_tenant_id from billing.reseller_customers c
    join billing.resellers r on r.tenant_id = c.reseller_tenant_id and r.active
    -- A suspended or deleted reseller business prices, earns and shows nothing (finding S-401).
    join identity.tenants t on t.id = c.reseller_tenant_id and t.status = 'active'
   where c.tenant_id = p_tenant
$$;
revoke all on function billing.reseller_of(uuid) from public;

-- The reseller tree may be at most three levels deep and never loops: prices and earnings walk up it (finding S-404).
-- Checked whenever a business joins or moves to a reseller, whoever does it (sign-up link or the super admin).
create or replace function billing.guard_reseller_tree() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare cur uuid := new.reseller_tenant_id; d int := 0;
begin
  -- Walk up from the new reseller: each step is one hop above this business.
  while cur is not null loop
    if cur = new.tenant_id then raise exception 'a reseller tree cannot loop' using errcode = 'P0001'; end if;
    d := d + 1;
    if d > 3 then raise exception 'a reseller tree is at most three levels deep' using errcode = 'P0001'; end if;
    select c.reseller_tenant_id into cur from billing.reseller_customers c where c.tenant_id = cur;
    if not found then cur := null; end if;
  end loop;
  -- d is now the hops from this business up to the top. Its own customers (and theirs) add their height below it.
  if d + (with recursive down(t, h) as (
            select x.tenant_id, 1 from billing.reseller_customers x where x.reseller_tenant_id = new.tenant_id
            union all
            select x.tenant_id, down.h + 1 from billing.reseller_customers x join down on x.reseller_tenant_id = down.t where down.h < 4)
          select coalesce(max(h), 0) from down) > 3 then
    raise exception 'a reseller tree is at most three levels deep' using errcode = 'P0001';
  end if;
  return new;
end $$;
revoke all on function billing.guard_reseller_tree() from public;
create trigger reseller_customers_tree before insert or update of reseller_tenant_id on billing.reseller_customers
  for each row execute function billing.guard_reseller_tree();

-- Every reseller customer and the active reseller it buys from, for the gateway's price list (S-405: the messaging
-- schema asks billing through a function rather than reading its tables).
create or replace function billing.reseller_pairs() returns table(tenant_id uuid, reseller_tenant_id uuid)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select c.tenant_id, c.reseller_tenant_id from billing.reseller_customers c
    join billing.resellers r on r.tenant_id = c.reseller_tenant_id and r.active
    join identity.tenants t on t.id = c.reseller_tenant_id and t.status = 'active'
$$;
revoke all on function billing.reseller_pairs() from public;

-- Whether the caller's business is an active reseller and, when a customer is named, whether it is one of its own.
-- Used by messaging.reseller_prices' write policy, so a reseller can price only its own customers.
create or replace function billing.my_customer(p_customer uuid) returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists (select 1 from billing.resellers r where r.tenant_id = app.current_tenant() and r.active)
     and (p_customer is null or exists (select 1 from billing.reseller_customers c
                                         where c.tenant_id = p_customer and c.reseller_tenant_id = app.current_tenant()))
$$;
revoke all on function billing.my_customer(uuid) from public;
grant execute on function billing.my_customer(uuid) to proveandlaunch_app;

-- The reseller's owner sets how customers reach it. Null clears a field. Audited in the reseller's own log.
create or replace function billing.reseller_set_contact(p_email text, p_phone text) returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare me uuid := app.current_tenant(); was billing.resellers;
begin
  if me is null or app.current_user_id() is null or app.current_role() <> 'owner' then
    raise exception 'only the owner sets this' using errcode = '42501';
  end if;
  select * into was from billing.resellers where tenant_id = me and active for update;
  if was.tenant_id is null then raise exception 'not a reseller' using errcode = '42501'; end if;
  update billing.resellers set support_email = nullif(btrim(p_email), ''), support_phone = nullif(btrim(p_phone), '') where tenant_id = me;
  insert into platform.audit_log(tenant_id, actor_user_id, actor_role, action, target_type, target_id, metadata)
    values (me, app.current_user_id(), app.current_role(), 'reseller.contact_set', 'business', me::text,
            jsonb_build_object('field', 'Support contact', 'before', concat_ws(' · ', was.support_email, was.support_phone),
                               'after', concat_ws(' · ', nullif(btrim(p_email), ''), nullif(btrim(p_phone), '')), 'label', 'Changed how customers reach you'));
end $$;
revoke all on function billing.reseller_set_contact(text, text) from public;
grant execute on function billing.reseller_set_contact(text, text) to proveandlaunch_app;

-- Pays a reseller its earnings from customers' texts (scheduled work only, through messaging.pay_reseller_earnings).
-- Adding credits can't overspend, so no spend lock is needed.
create or replace function billing.reseller_earning(p_reseller uuid, p_credits int) returns void
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if p_credits <= 0 then return; end if;
  insert into billing.credit_ledger(tenant_id, delta, reason, kind, actor_user_id)
    values (p_reseller, p_credits, 'Earnings from your customers'' texts', 'earning', null);
end $$;
revoke all on function billing.reseller_earning(uuid, int) from public;

-- my_reseller (0097) plus the contact details: the reseller's own, and those of the reseller this business buys from.
drop function billing.my_reseller();
create function billing.my_reseller()
returns table(is_reseller boolean, level text, code text, active boolean, max_customers int, max_owed_credits int, customers_top_up boolean,
              customers int, buys_from text, owed_credits int, owed_limit int, may_top_up boolean,
              support_email text, support_phone text, buys_from_email text, buys_from_phone text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select r.tenant_id is not null, r.level, r.code, r.active, r.max_customers, r.max_owed_credits, r.customers_top_up,
         (select count(*)::int from billing.reseller_customers x where x.reseller_tenant_id = me.t),
         p.display_name, c.owed_credits, c.owed_limit, billing.can_self_topup(me.t),
         r.support_email, r.support_phone, p.support_email, p.support_phone
    from (select app.current_tenant() t) me
    left join billing.resellers r on r.tenant_id = me.t
    left join billing.reseller_customers c on c.tenant_id = me.t
    left join billing.resellers p on p.tenant_id = c.reseller_tenant_id
   where me.t is not null
$$;
revoke all on function billing.my_reseller() from public;
grant execute on function billing.my_reseller() to proveandlaunch_app;

-- ---------- Branding: the reseller's look for its customers ----------

-- The branded-app look of the reseller the caller's business buys from (only an active reseller that has set an app
-- name). Only the look: never the reseller's domain or anything else of its settings.
create or replace function business.my_reseller_brand()
returns table(app_name text, logo_mime text, logo bytea, brand_colour text, accent_colour text, powered_by boolean)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select b.app_name, b.logo_mime, b.logo, b.brand_colour, b.accent_colour, coalesce(b.powered_by, business.powered_by_default())
    from business.branding b
   where b.tenant_id = billing.reseller_of(app.current_tenant()) and b.app_name is not null and app.current_tenant() is not null
$$;
revoke all on function business.my_reseller_brand() from public;
grant execute on function business.my_reseller_brand() to proveandlaunch_app;

-- ---------- The reseller's prices ----------

create table messaging.reseller_prices (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references identity.tenants(id),             -- the reseller (RLS key)
  customer_tenant_id uuid references identity.tenants(id),              -- null: every customer without its own line
  country text not null check (country ~ '^[A-Z]{2}$'),
  network text not null default '*' check (network ~ '^([a-z0-9_]{1,20}|\*)$'),
  -- At most three times the reseller's price plus 5 credits a part: a typo can't turn a text into a fortune.
  markup_pct numeric(5,2) not null default 0 check (markup_pct between 0 and 300),
  markup_ucr bigint not null default 0 check (markup_ucr between 0 and 5000000),
  updated_by uuid not null,
  updated_at timestamptz not null default now(),
  check (markup_pct > 0 or markup_ucr > 0),
  check (customer_tenant_id is null or customer_tenant_id <> tenant_id)
);
create unique index reseller_prices_key on messaging.reseller_prices
  (tenant_id, coalesce(customer_tenant_id, '00000000-0000-0000-0000-000000000000'), country, network);
create index reseller_prices_customer on messaging.reseller_prices(customer_tenant_id) where customer_tenant_id is not null;

-- Who changed a line is always the signed-in person (never what the app sends), and a reseller keeps at most 200 lines.
-- A line for one customer is also written to that customer's own audit log, so it can see who changed its price.
create or replace function messaging.guard_reseller_price() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'DELETE' then
    if old.customer_tenant_id is not null then
      insert into platform.audit_log(tenant_id, actor_user_id, actor_role, action, target_type, target_id, metadata)
        values (old.customer_tenant_id, app.current_user_id(), app.current_role(), 'reseller.price_removed', 'business', old.customer_tenant_id::text,
                jsonb_build_object('field', 'SMS price ' || old.country || ' ' || old.network, 'before', old.markup_pct || '% + ' || old.markup_ucr || ' µcr',
                                   'after', 'Your reseller''s price for all its customers', 'label', 'Your reseller changed your SMS price'));
    end if;
    return old;
  end if;
  if app.current_user_id() is null then raise exception 'no signed-in person' using errcode = '42501'; end if;
  new.updated_by := app.current_user_id();
  new.updated_at := now();
  -- One writer at a time per reseller, so two saves can't both pass the 200-line count (finding S-403).
  perform pg_advisory_xact_lock(hashtextextended('messaging.reseller_prices:' || new.tenant_id::text, 0));
  if tg_op = 'INSERT' and (select count(*) from messaging.reseller_prices where tenant_id = new.tenant_id) >= 200 then
    raise exception 'at most 200 price lines' using errcode = 'P0001';
  end if;
  if tg_op = 'UPDATE' and (new.tenant_id <> old.tenant_id or new.customer_tenant_id is distinct from old.customer_tenant_id
                           or new.country <> old.country or new.network <> old.network) then
    raise exception 'only the markup can change' using errcode = '42501';
  end if;
  if new.customer_tenant_id is not null then
    insert into platform.audit_log(tenant_id, actor_user_id, actor_role, action, target_type, target_id, metadata)
      values (new.customer_tenant_id, app.current_user_id(), app.current_role(), 'reseller.price_set', 'business', new.customer_tenant_id::text,
              jsonb_build_object('field', 'SMS price ' || new.country || ' ' || new.network,
                                 'before', case when tg_op = 'UPDATE' then old.markup_pct || '% + ' || old.markup_ucr || ' µcr' else '—' end,
                                 'after', new.markup_pct || '% + ' || new.markup_ucr || ' µcr', 'label', 'Your reseller changed your SMS price'));
  end if;
  return new;
end $$;
revoke all on function messaging.guard_reseller_price() from public;
create trigger reseller_prices_guard before insert or update or delete on messaging.reseller_prices
  for each row execute function messaging.guard_reseller_price();

alter table messaging.reseller_prices enable row level security;
alter table messaging.reseller_prices force row level security;
-- The reseller reads its own lines; the super admin reads all. A customer reads none (it sees its own price only).
create policy reseller_prices_read on messaging.reseller_prices for select
  using ((select app.is_platform()) or tenant_id = (select app.current_tenant()));
-- Only the reseller's owner writes, only for its own customers (or all of them), and only while it is an active reseller.
create policy reseller_prices_insert on messaging.reseller_prices for insert
  with check (tenant_id = (select app.current_tenant()) and (select app.current_role()) = 'owner' and billing.my_customer(customer_tenant_id));
create policy reseller_prices_update on messaging.reseller_prices for update
  using (tenant_id = (select app.current_tenant()) and (select app.current_role()) = 'owner')
  with check (tenant_id = (select app.current_tenant()) and billing.my_customer(customer_tenant_id));
create policy reseller_prices_delete on messaging.reseller_prices for delete
  using ((select app.is_platform()) or (tenant_id = (select app.current_tenant()) and (select app.current_role()) = 'owner'));
grant select, delete on messaging.reseller_prices to proveandlaunch_app;
grant insert (tenant_id, customer_tenant_id, country, network, markup_pct, markup_ucr) on messaging.reseller_prices to proveandlaunch_app;
grant update (markup_pct, markup_ucr) on messaging.reseller_prices to proveandlaunch_app;

-- ---------- Earnings ----------

-- One row per saved batch and reseller, never updated, so customers' sends never wait on one shared row (S-400);
-- the screens and the payout add them up.
create table messaging.reseller_earnings (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references identity.tenants(id),  -- the reseller
  day date not null default current_date,
  earned_ucr bigint not null check (earned_ucr > 0),
  parts bigint not null check (parts >= 0)                   -- customers' text parts that earned something
);
create index reseller_earnings_reseller on messaging.reseller_earnings(tenant_id, day);
alter table messaging.reseller_earnings enable row level security;
alter table messaging.reseller_earnings force row level security;
create policy reseller_earnings_read on messaging.reseller_earnings for select
  using ((select app.is_platform()) or tenant_id = (select app.current_tenant()));
grant select on messaging.reseller_earnings to proveandlaunch_app;

-- What has been paid out so far, in µcr (always whole credits), so the part of a credit left over carries.
create table messaging.reseller_paid (
  tenant_id uuid primary key references identity.tenants(id),
  paid_ucr bigint not null default 0 check (paid_ucr >= 0),
  paid_at timestamptz
);
alter table messaging.reseller_paid enable row level security;
alter table messaging.reseller_paid force row level security;
create policy reseller_paid_read on messaging.reseller_paid for select
  using ((select app.is_platform()) or tenant_id = (select app.current_tenant()));
grant select on messaging.reseller_paid to proveandlaunch_app;

-- ---------- Pricing ----------

-- The business's own price (the super admin's override): exact network and class before '*', newest first.
create or replace function messaging.own_price(p_tenant uuid, p_country text, p_network text, p_class text) returns bigint
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select r.price_ucr from messaging.rate_cards r
   where r.tenant_id = p_tenant and r.country = p_country and r.network in (p_network, '*') and r.class in (p_class, '*') and r.starts_at <= now()
   order by (r.network = '*'), (r.class = '*'), r.starts_at desc, r.id desc limit 1
$$;
revoke all on function messaging.own_price(uuid, text, text, text) from public;

-- The reseller level for a business: its active reseller, the reseller's own price for this text and the markup line
-- that applies (the line for this customer before the line for all customers, exact network before '*'). Nothing when
-- there is no reseller, no line, or the reseller itself has no price. p_depth stops a chain after three levels.
create or replace function messaging.reseller_level(p_tenant uuid, p_country text, p_network text, p_class text, p_depth int)
returns table(reseller uuid, base_ucr bigint, markup_pct numeric, markup_ucr bigint)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare r uuid; m messaging.reseller_prices; b bigint;
begin
  if p_depth >= 3 then return; end if;
  r := billing.reseller_of(p_tenant);
  if r is null then return; end if;
  select * into m from messaging.reseller_prices x
   where x.tenant_id = r and (x.customer_tenant_id = p_tenant or x.customer_tenant_id is null)
     and x.country = p_country and x.network in (p_network, '*')
   order by (x.customer_tenant_id is null), (x.network = '*') limit 1;
  if m.id is null then return; end if;
  b := messaging.price_at(r, p_country, p_network, p_class, p_depth + 1);
  if b is null then return; end if;
  return query select r, b, m.markup_pct, m.markup_ucr;
end $$;
revoke all on function messaging.reseller_level(uuid, text, text, text, int) from public;

-- price_for (0085) with the reseller level, at a depth. Levels, in order: the business's own price; its reseller's
-- price plus the reseller's markup; its plan's price; the cost-plus price of its route; the platform's list price.
create or replace function messaging.price_at(p_tenant uuid, p_country text, p_network text, p_class text, p_depth int) returns bigint
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare v bigint; l record;
begin
  v := messaging.own_price(p_tenant, p_country, p_network, p_class);
  if v is not null then return v; end if;
  select * into l from messaging.reseller_level(p_tenant, p_country, p_network, p_class, p_depth);
  if l.reseller is not null then
    return ceil(l.base_ucr * (1 + l.markup_pct / 100) + l.markup_ucr)::bigint;
  end if;
  return coalesce(
    (select r.price_ucr from messaging.rate_cards r
      where r.plan_id = (select tp.plan_id from messaging.tenant_price_plans tp where tp.tenant_id = p_tenant)
        and r.country = p_country and r.network in (p_network, '*') and r.class in (p_class, '*') and r.starts_at <= now()
      order by (r.network = '*'), (r.class = '*'), r.starts_at desc, r.id desc limit 1),
    messaging.markup_price(p_tenant, p_country, p_network, p_class),
    (select r.price_ucr from messaging.rate_cards r
      where r.country = p_country and r.network in (p_network, '*') and r.class in (p_class, '*') and r.starts_at <= now()
        and r.tenant_id is null and r.plan_id is null
      order by (r.network = '*'), (r.class = '*'), r.starts_at desc, r.id desc limit 1));
end $$;
revoke all on function messaging.price_at(uuid, text, text, text, int) from public;

-- Same signature, owner and grants as before (gw_accept, my_price and the console call it); now through price_at.
create or replace function messaging.price_for(p_tenant uuid, p_country text, p_network text, p_class text) returns bigint
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select messaging.price_at(p_tenant, p_country, p_network, p_class, 0)
$$;

-- The reseller level only when it is what priced this business's text (no override of its own), for the earnings.
-- p_depth: how far up the tree this business is from the customer that sent, so each level's price is worked out at
-- the same depth as the charge was (finding S-397).
create or replace function messaging.reseller_priced(p_tenant uuid, p_country text, p_network text, p_class text, p_depth int)
returns table(reseller uuid, base_ucr bigint)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select l.reseller, l.base_ucr from messaging.reseller_level(p_tenant, p_country, p_network, p_class, p_depth) l
   where messaging.own_price(p_tenant, p_country, p_network, p_class) is null
$$;
revoke all on function messaging.reseller_priced(uuid, text, text, text, int) from public;

-- After each save of messages: what each reseller up the tree earned on them. A customer's paid amount is what was
-- charged (free skips are 0 and earn nothing); its reseller earned that less its own price for the same parts, and the
-- reseller's reseller earned the reseller's price less its own, and so on. Statement-level, so a batch of 1,000 texts
-- is a few grouped reads, not 1,000.
-- What passes up to the next level is never more than what came in (finding S-396): a price changed by another
-- session between the charge and this trigger can lower an earning to 0 but never pay a level more than the customer
-- paid, so the earnings of all levels together can never exceed what customers were charged.
create or replace function messaging.note_reseller_earnings() returns trigger
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare t uuid; g record; cur uuid; paid bigint; up record; d int; earned bigint;
begin
  for t in select distinct n.tenant_id from new_rows n loop
    continue when billing.reseller_of(t) is null;
    for g in select n.country, n.network, n.class, sum(n.price_ucr)::bigint paid, sum(n.parts)::bigint parts
               from new_rows n where n.tenant_id = t and n.price_ucr > 0 group by 1, 2, 3 loop
      cur := t; paid := g.paid; d := 0;
      while d < 3 loop
        select * into up from messaging.reseller_priced(cur, g.country, g.network, g.class, d);
        exit when up.reseller is null;
        earned := greatest(paid - up.base_ucr * g.parts, 0);
        if earned > 0 then
          insert into messaging.reseller_earnings(tenant_id, earned_ucr, parts) values (up.reseller, earned, g.parts);
        end if;
        cur := up.reseller; paid := least(paid, up.base_ucr * g.parts); d := d + 1;
      end loop;
    end loop;
  end loop;
  return null;
end $$;
revoke all on function messaging.note_reseller_earnings() from public;
create trigger messages_reseller_earnings after insert on messaging.messages
  referencing new table as new_rows for each statement execute function messaging.note_reseller_earnings();

-- Pays every reseller the whole credits it has earned so far (scheduled work only, every run of the jobs route): the
-- owner chose instant access over a refund hold (21 Dec 2026, S-398). The part of a credit left over waits for the next
-- run. Returns resellers paid and credits paid.
create or replace function messaging.pay_reseller_earnings() returns table(resellers int, credits bigint)
language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare e record; v_paid bigint; v_credits bigint; n int := 0; total bigint := 0;
begin
  if not (app.is_platform() and app.current_user_id() = '00000000-0000-0000-0000-000000000000'::uuid) then
    raise exception 'scheduled work only' using errcode = '42501';
  end if;
  -- Only resellers that are still on and whose business is active are paid; the rest wait (finding S-401).
  for e in select x.tenant_id, sum(x.earned_ucr)::bigint earned from messaging.reseller_earnings x
            where exists (select 1 from identity.tenants t where t.id = x.tenant_id and t.status = 'active')
              and exists (select 1 from billing.resellers r where r.tenant_id = x.tenant_id and r.active)
            group by 1 loop
    insert into messaging.reseller_paid(tenant_id) values (e.tenant_id) on conflict do nothing;
    select p.paid_ucr into v_paid from messaging.reseller_paid p where p.tenant_id = e.tenant_id for update;
    v_credits := (e.earned - v_paid) / 1000000;
    continue when v_credits < 1;
    perform billing.reseller_earning(e.tenant_id, least(v_credits, 2000000000)::int);
    update messaging.reseller_paid set paid_ucr = paid_ucr + least(v_credits, 2000000000) * 1000000, paid_at = now() where tenant_id = e.tenant_id;
    n := n + 1; total := total + least(v_credits, 2000000000);
  end loop;
  return query select n, total;
end $$;
revoke all on function messaging.pay_reseller_earnings() from public;
grant execute on function messaging.pay_reseller_earnings() to proveandlaunch_app;

-- ---------- The gateway ----------

-- Every reseller customer's markup lines in force, one per customer, country and network (its own line before the line
-- for all customers), with who it buys from and whether the line is its own (which beats any line for all customers), so the gateway's early price check and the API's estimate price the
-- reseller level like price_for. gw_accept still prices every message itself.
create or replace function messaging.gw_reseller_prices()
returns table(tenant_id uuid, reseller_id uuid, country text, network text, markup_pct numeric, markup_ucr bigint, own boolean)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select distinct on (c.tenant_id, m.country, m.network) c.tenant_id, c.reseller_tenant_id, m.country, m.network, m.markup_pct, m.markup_ucr,
         m.customer_tenant_id is not null
    from billing.reseller_pairs() c
    join messaging.reseller_prices m on m.tenant_id = c.reseller_tenant_id and (m.customer_tenant_id = c.tenant_id or m.customer_tenant_id is null)
   order by c.tenant_id, m.country, m.network, (m.customer_tenant_id is null)
$$;
revoke all on function messaging.gw_reseller_prices() from public;

-- grant_gateway (0120) plus gw_reseller_prices.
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
    'messaging.gw_may_spend(uuid, bigint)', 'messaging.gw_auto_reply(bigint, text)',
    'messaging.gw_probes_due(int)', 'messaging.gw_probe_sent(bigint, text)', 'messaging.gw_probe_report(uuid, text, text)',
    'messaging.gw_ported_numbers()', 'messaging.gw_reseller_prices()'] loop
    execute format('grant execute on function %s to proveandlaunch_smsgw', f);
  end loop;
  return true;
end $$;
select messaging.grant_gateway();
