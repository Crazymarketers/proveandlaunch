-- Platform console (Phase 1): the fields the super admin screens show and change.

-- Businesses
alter table identity.tenants
  add column country text,
  add column website text,
  add column plan_key text not null default 'growth',
  add column products jsonb not null default '{"ideas": false, "sales": true}'::jsonb,
  add column renews_on date,
  add column delete_after timestamptz;          -- set while a deletion is pending; restore clears it
alter table identity.tenants drop constraint tenants_status_check;
alter table identity.tenants add constraint tenants_status_check check (status in ('active','invited','suspended','deleting','deleted'));

-- Price book: one row per published version. Plans and operation prices live inside it.
create table admin.price_book (
  version int primary key,
  unit_price_cents numeric(10,4) not null check (unit_price_cents > 0),   -- what one credit costs a business
  note text not null,
  starts text not null,
  published_by uuid,
  published_at timestamptz not null default now()
);
create table admin.operation_prices (
  version int not null references admin.price_book(version),
  key text not null,
  name text not null,
  description text not null,
  credits numeric(10,2) not null check (credits > 0),
  partner_cost_cents numeric(10,4) not null check (partner_cost_cents >= 0),
  sort int not null default 0,
  primary key (version, key)
);
alter table admin.plans add column sort int not null default 0;

-- Credits: what kind of movement, and an optional note
alter table billing.credit_ledger add column kind text not null default 'adjustment'
  check (kind in ('opening','purchase','promo','correction','refund','usage','plan','adjustment'));

-- Usage that partners bill us for. One row can stand for many units (seeded months are aggregated).
alter table integrations.provider_calls add column units int not null default 1 check (units > 0);
alter table integrations.provider_calls add column credits int not null default 0;

-- Partners: how they show in the console, and how businesses see them (never the provider's name)
alter table integrations.providers drop constraint providers_category_check;
alter table integrations.providers add constraint providers_category_check
  check (category in ('signals','contacts','verification','voice','ai','payments','ads','research'));
alter table integrations.providers
  add column pillar text not null default 'Sales data',
  add column business_label text not null default '',
  add column key_type text not null default 'Platform key' check (key_type in ('Platform key','Customer sign-in','Self-hosted')),
  add column used_for text not null default '',
  add column backup text not null default 'None',
  add column paused boolean not null default false,
  add column spend_cap_cents bigint,
  add column sort int not null default 0;
alter table integrations.provider_keys add column prefix text not null default '';

-- Routing: one choice per capability, from the allowed list in platform/integrations/routing.ts
alter table integrations.routing add column choices jsonb not null default '{}'::jsonb;

-- Platform-wide switches (routing rules and similar)
create table admin.platform_settings (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now(),
  updated_by uuid
);

-- Security alerts: the console's Open / Investigating / Closed
alter table admin.security_alerts drop constraint security_alerts_status_check;
update admin.security_alerts set status = case status when 'escalated' then 'investigating' when 'resolved' then 'closed' else status end;
alter table admin.security_alerts add constraint security_alerts_status_check check (status in ('open','investigating','closed'));

-- Incidents: who gets told, and which businesses are affected
alter table admin.incidents add column notify boolean not null default true;
alter table admin.incidents add column affected jsonb not null default '[]'::jsonb;
alter table admin.incidents add column summary text not null default '';

-- Support access: waiting for consent → approved → open (60 minutes) → ended, or cancelled
alter table admin.support_access drop constraint support_access_status_check;
update admin.support_access set status = case status when 'pending' then 'waiting' when 'granted' then 'approved' when 'declined' then 'cancelled' else status end;
alter table admin.support_access alter column status set default 'waiting';
alter table admin.support_access add constraint support_access_status_check check (status in ('waiting','approved','open','ended','cancelled'));
alter table admin.support_access add column opened_at timestamptz;

-- Background work the console can retry or pause. Real queues (Inngest) report into these later.
create table platform.failed_jobs (
  id text primary key,
  tenant_id uuid references identity.tenants(id),
  provider_key text not null,
  error text not null,
  attempts int not null default 1,
  status text not null default 'failed' check (status in ('failed','retrying','done')),
  created_at timestamptz not null default now()
);
create table platform.webhook_deliveries (
  id text primary key,
  tenant_id uuid references identity.tenants(id),
  event text not null,
  target text not null,
  error text not null,
  attempts int not null default 1,
  status text not null default 'failed' check (status in ('failed','delivered')),
  created_at timestamptz not null default now()
);
create table platform.queues (
  key text primary key,
  name text not null,
  metric text not null,
  detail text not null,
  health text not null default 'ok' check (health in ('ok','warn','bad')),
  paused boolean not null default false,
  sort int not null default 0
);

-- RLS: price book is readable by anyone signed in (owners see their prices); everything else is platform-only.
do $$
declare t text;
begin
  foreach t in array array['admin.price_book','admin.operation_prices'] loop
    execute format('alter table %s enable row level security', t);
    execute format('alter table %s force row level security', t);
    execute format('create policy read_signed_in on %s for select using (app.has_context())', t);
    execute format('create policy platform_write on %s for all using (app.is_platform()) with check (app.is_platform())', t);
  end loop;
  foreach t in array array['admin.platform_settings','platform.failed_jobs','platform.webhook_deliveries','platform.queues'] loop
    execute format('alter table %s enable row level security', t);
    execute format('alter table %s force row level security', t);
    execute format('create policy platform_only on %s using (app.is_platform()) with check (app.is_platform())', t);
  end loop;
end $$;

grant select, insert, update on admin.price_book, admin.operation_prices, admin.platform_settings,
  platform.failed_jobs, platform.webhook_deliveries, platform.queues to proveandlaunch_app;
