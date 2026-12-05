-- Business payments: each business connects its OWN Stripe account (Stripe Connect, the business keeps a full Stripe
-- dashboard and Stripe sets its fees) and its team sends invoices to customers for the business's products.
-- The platform's own billing (billing schema) is separate and unchanged. No secret key is stored here: only the
-- connected account's id (acct_…), which is useless without the platform's key.

create schema if not exists payments;
grant usage on schema payments to proveandlaunch_app;

-- The business's connected Stripe account. One per business.
create table payments.accounts (
  tenant_id uuid primary key references identity.tenants(id),
  stripe_account_id text not null unique check (stripe_account_id ~ '^acct_[A-Za-z0-9]{6,64}$'),
  status text not null default 'onboarding' check (status in ('onboarding','ready','restricted','disconnected')),
  charges_enabled boolean not null default false,
  details_submitted boolean not null default false,
  display_name text not null default '' check (length(display_name) <= 120),
  requirements_due int not null default 0 check (requirements_due >= 0),
  livemode boolean not null default false,
  connected_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- What the business sells. Salespeople pick from these, so a price is set once, by the owner.
create table payments.products (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  name text not null check (length(name) between 1 and 120),
  description text not null default '' check (length(description) <= 500),
  unit_amount_cents int not null check (unit_amount_cents between 50 and 99999999),
  currency text not null default 'usd' check (currency in ('usd','cad','gbp','eur','aud')),
  active boolean not null default true,
  -- Made in the business's Stripe account the first time the product is invoiced; cleared when the price changes.
  stripe_product_id text,
  stripe_price_id text,
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index on payments.products(tenant_id, active, name);

-- The customer record in the business's Stripe account, one per email address.
create table payments.customers (
  tenant_id uuid not null references identity.tenants(id),
  email citext not null check (length(email::text) <= 254),
  stripe_customer_id text not null,
  created_at timestamptz not null default now(),
  primary key (tenant_id, email)
);

create table payments.invoices (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  lead_id uuid,                                  -- the sales lead it was sent from (sales module's id, no foreign key across modules)
  customer_name text not null check (length(customer_name) between 1 and 200),
  customer_email citext not null check (length(customer_email::text) <= 254),
  lines jsonb not null check (jsonb_typeof(lines) = 'array'),
  amount_cents int not null check (amount_cents > 0),
  currency text not null check (currency in ('usd','cad','gbp','eur','aud')),
  note text not null default '' check (length(note) <= 500),
  due_days int not null check (due_days between 1 and 90),
  status text not null default 'draft' check (status in ('draft','open','paid','void','uncollectible','failed')),
  stripe_invoice_id text unique,
  number text,
  hosted_url text,
  pdf_url text,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  paid_at timestamptz,
  voided_at timestamptz,
  last_payment_error text check (last_payment_error is null or length(last_payment_error) <= 200)
);
create index on payments.invoices(tenant_id, lead_id, created_at desc);
create index on payments.invoices(tenant_id, created_at desc);

-- Each Stripe event from a connected account is applied once.
create table payments.stripe_events (
  id text primary key,
  tenant_id uuid not null references identity.tenants(id),
  type text not null,
  received_at timestamptz not null default now()
);

-- Stripe names the connected account; the webhook needs the business before it has a context.
create or replace function payments.tenant_for_account(p_account text)
returns uuid language sql stable security definer set search_path = pg_catalog, public, extensions as $$
  select tenant_id from payments.accounts where stripe_account_id = p_account
$$;
revoke execute on function payments.tenant_for_account(text) from public;
grant execute on function payments.tenant_for_account(text) to proveandlaunch_app;

-- Row-level security. Everyone in the business can read; writes are narrower than the app's checks, as a second wall:
-- only the owner (or the system acting on a Stripe event) changes the account, products and customers, and a
-- salesperson can only create or change invoices they sent.
do $$
declare t text;
begin
  foreach t in array array['payments.accounts','payments.products','payments.customers','payments.invoices','payments.stripe_events'] loop
    execute format('alter table %s enable row level security', t);
    execute format('alter table %s force row level security', t);
    execute format('create policy tenant_read on %s for select using (app.is_platform() or tenant_id = app.current_tenant())', t);
  end loop;
  foreach t in array array['payments.accounts','payments.products'] loop
    execute format($p$create policy owner_write on %s for all
      using (app.is_platform() or (tenant_id = app.current_tenant() and app.current_role() in ('owner','system')))
      with check (app.is_platform() or (tenant_id = app.current_tenant() and app.current_role() in ('owner','system')))$p$, t);
  end loop;
end $$;

-- The first invoice for a product makes it in the business's Stripe account, whoever sends it; a salesperson may record
-- those Stripe ids and nothing else about a product.
create policy team_link on payments.products for update
  using (tenant_id = app.current_tenant() and app.current_role() = 'sales')
  with check (tenant_id = app.current_tenant() and app.current_role() = 'sales');
create or replace function payments.guard_product_update() returns trigger
language plpgsql set search_path = pg_catalog, public, extensions as $$
begin
  if app.current_role() = 'sales' and (new.name, new.description, new.unit_amount_cents, new.currency, new.active, new.tenant_id, new.created_by)
      is distinct from (old.name, old.description, old.unit_amount_cents, old.currency, old.active, old.tenant_id, old.created_by) then
    raise exception 'Only the owner can change products' using errcode = '42501';
  end if;
  return new;
end $$;
create trigger products_guard_update before update on payments.products for each row execute function payments.guard_product_update();

-- Customers are created when anyone in sales sends the first invoice to that address.
create policy team_write on payments.customers for insert
  with check (app.is_platform() or (tenant_id = app.current_tenant() and app.current_role() in ('owner','sales','system')));

create policy invoice_insert on payments.invoices for insert
  with check (app.is_platform() or (tenant_id = app.current_tenant() and (app.current_role() in ('owner','system')
    or (app.current_role() = 'sales' and created_by = app.current_user_id()))));
create policy invoice_update on payments.invoices for update
  using (app.is_platform() or (tenant_id = app.current_tenant() and (app.current_role() in ('owner','system')
    or (app.current_role() = 'sales' and created_by = app.current_user_id()))))
  with check (app.is_platform() or (tenant_id = app.current_tenant() and (app.current_role() in ('owner','system')
    or (app.current_role() = 'sales' and created_by = app.current_user_id()))));

create policy event_insert on payments.stripe_events for insert
  with check (app.is_platform() or tenant_id = app.current_tenant());

grant select, insert, update on payments.accounts, payments.products, payments.invoices to proveandlaunch_app;
grant select, insert on payments.customers, payments.stripe_events to proveandlaunch_app;

-- The sales timeline shows invoices: sent by a rep, paid or failed as Stripe reports it.
alter table sales.activities drop constraint activities_kind_check;
alter table sales.activities add constraint activities_kind_check check (kind in ('call','email','meeting','text','note','stage','sequence','invoice'));
alter table sales.activities drop constraint activities_person_or_system;
alter table sales.activities add constraint activities_person_or_system check (user_id is not null or kind in ('sequence','call','text','invoice'));
