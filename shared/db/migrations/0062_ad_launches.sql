-- Run the ads: launches and real results (overnight gap review 2026-12-06).
--
-- Until now an approved ad draft went nowhere: publishing waits for the Meta and Google connection, and nothing ever
-- reported real results, so learning's "ad results" never filled and the loop (test → launch → learn) stopped at approval.
-- A business now records where it launched an approved ad (on its own ad account), gets a tracked link, and reports what
-- happened (typed in or pasted from the ad platform's export). Each report publishes ad.results_reported, which learning
-- already turns into prediction vs reality. When the ads connection exists, a sync job writes the same rows (source 'sync').
--
-- Same protections as the other ads tables: tenant isolation, forced RLS, salespeople refused (no_sales), and the support
-- gate (staff read only during an owner-approved support session and never write).

create table ads.launches (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  draft_id uuid not null references ads.campaign_drafts(id),
  channel text not null check (channel in ('meta','google','linkedin','tiktok','other')),
  landing_url text not null check (char_length(landing_url) between 10 and 500 and landing_url like 'https://%'),
  tracked_url text not null check (char_length(tracked_url) <= 900 and tracked_url like 'https://%'),
  daily_budget_cents int check (daily_budget_cents between 0 and 100000000),
  started_on date not null,
  stopped_on date check (stopped_on is null or stopped_on >= started_on),
  status text not null default 'live' check (status in ('live','stopped')),
  created_by uuid not null references identity.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, draft_id, channel)
);
create index on ads.launches(tenant_id, created_at desc);

create table ads.results (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  launch_id uuid not null references ads.launches(id),
  period_start date not null,
  period_end date not null check (period_end >= period_start),
  impressions int not null check (impressions between 0 and 2000000000),
  clicks int not null check (clicks >= 0 and clicks <= impressions),
  conversions int not null check (conversions >= 0 and conversions <= impressions),
  spend_cents bigint not null check (spend_cents between 0 and 100000000000),
  source text not null default 'manual' check (source in ('manual','paste','sync')),
  reported_by uuid not null references identity.users(id),
  created_at timestamptz not null default now()
);
create index on ads.results(tenant_id, launch_id, period_start);
-- One report per period: overlapping periods would count the same impressions twice in learning. The ads module refuses
-- overlaps under a per-launch lock (an exclusion constraint would need the btree_gist extension, which the migration role
-- can't install on the hosted database); this unique index stops the commonest repeat, the same period sent twice.
create unique index results_one_per_period on ads.results(launch_id, period_start, period_end);

do $$
declare t text;
begin
  foreach t in array array['ads.launches','ads.results'] loop
    execute format('alter table %s enable row level security', t);
    execute format('alter table %s force row level security', t);
    execute format('create policy tenant_isolation on %s using (app.is_platform() or tenant_id = app.current_tenant()) with check (app.is_platform() or tenant_id = app.current_tenant())', t);
    execute format('create policy no_sales on %s as restrictive for all using (not app.is_sales()) with check (not app.is_sales())', t);
    execute format(
      'create policy support_gate on %s as restrictive for all to public '
      'using (not app.is_staff() or app.support_open(tenant_id)) with check (not app.is_staff())', t);
  end loop;
end $$;

grant select, insert on ads.launches to proveandlaunch_app;
grant update (status, stopped_on, updated_at) on ads.launches to proveandlaunch_app;
-- Results are append-only: a wrong report is not edited in place, because learning has already counted it.
grant select, insert on ads.results to proveandlaunch_app;
