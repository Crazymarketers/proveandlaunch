-- Live activity while a focus group is built (2026-12-10).
--
-- Preparing an experiment (gathering evidence, writing the simulated people, proposing the focus group) writes one line
-- per step here, so the screen can show the work as it happens instead of a still page. Lines are written by the app in
-- the business's own words: never a provider, engine or source name, and never a raw error. Each new preparation clears
-- the experiment's old lines.
--
-- No foreign key to research.experiments on purpose: lines are written from their own short transactions while the
-- preparing transaction holds the experiment row FOR UPDATE, and a foreign key check would wait on that lock forever.
-- Experiments are never deleted by the app; the lines are only read through an experiment the business can see.

create table research.prepare_log (
  id bigint generated always as identity primary key,
  tenant_id uuid not null references identity.tenants(id),
  experiment_id uuid not null,
  at timestamptz not null default clock_timestamp(),
  step text not null check (step in ('start','evidence','understand','listen','personas','ready')),
  text text not null check (char_length(text) between 1 and 200),
  done int check (done >= 0),
  total int check (total >= 0)
);
create index on research.prepare_log(tenant_id, experiment_id, id);

alter table research.prepare_log enable row level security;
alter table research.prepare_log force row level security;
create policy tenant_isolation on research.prepare_log
  using ((select app.is_platform()) or tenant_id = (select app.current_tenant()))
  with check ((select app.is_platform()) or tenant_id = (select app.current_tenant()));
create policy no_sales on research.prepare_log as restrictive for all
  using (not (select app.is_sales())) with check (not (select app.is_sales()));
-- Staff read it only during an open support session, like the rest of a business's research.
create policy support_gate on research.prepare_log as restrictive for all to public
  using (not (select app.is_staff()) or app.support_open(tenant_id)) with check (not (select app.is_staff()));

grant select, insert, delete on research.prepare_log to proveandlaunch_app;

-- What we understood about the business (step 2 of the 2026-12-10 design): what is sold and what it replaces, who uses
-- it and who pays, what starts a search, how risky switching is, the price level, the jobs people are getting done, and
-- the market and country. Written while preparing, shown above the focus group so mistakes are caught before approval,
-- and used to write every persona. Business content: read under the same RLS and support gate as the experiment.
alter table research.experiments add column use_case jsonb check (use_case is null or jsonb_typeof(use_case) = 'object');
grant update (use_case) on research.experiments to proveandlaunch_app;

-- What people are saying (step 3): public discussion platforms on Console → Integrations, official access only. Each
-- starts disconnected; its adapter is switched on by <PLATFORM>_ADAPTER=live and (except Hacker News) a key on the console.
-- Display names are platform names: console only. Businesses see business_label and kinds of place ("forums").
insert into integrations.providers(key, display_name, category, status, pillar, business_label, key_type, used_for, backup, sort)
values
  ('hackernews', 'Hacker News', 'research', 'disconnected', 'Research', 'Forums', 'Platform key', 'Public forum stories and comments (open API, no key needed: leave the key empty)', 'None', 300),
  ('youtube', 'YouTube', 'research', 'disconnected', 'Research', 'Video comments', 'Platform key', 'Top comments on videos about the subject, by country and language (YouTube Data API)', 'None', 301),
  ('bluesky', 'Bluesky', 'research', 'disconnected', 'Research', 'Social posts', 'Platform key', 'Public posts by language (handle:app-password)', 'None', 302),
  ('reddit', 'Reddit', 'research', 'disconnected', 'Research', 'Communities', 'Platform key', 'Community posts (needs Reddit''s commercial Data API agreement; client-id:secret)', 'None', 303),
  ('x_api', 'X', 'research', 'disconnected', 'Research', 'Social posts', 'Platform key', 'Recent public posts by language (paid X API plan, bearer token)', 'None', 304)
on conflict (key) do nothing;

-- The posts themselves, one row each: what was said (plain text, no author), its link, date and kind of place, and how
-- we read it (praise / complaint / question / neutral, themes, the speaker's inferred role and context: never an
-- identity). Raw posts expire after 30 days (YouTube's limit, applied to all); the voices built from them stay on the
-- experiment as counts and labels. No foreign key to the experiment, for the same lock reason as prepare_log.
create table research.discussion_items (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  experiment_id uuid not null,
  place text not null check (place in ('forum','q_and_a','video_comments','social','community')),
  url text not null check (url ~ '^https://' and char_length(url) <= 500),
  published_at date,
  text text not null check (char_length(text) between 1 and 600),
  stance text not null check (stance in ('praise','complaint','question','neutral')),
  themes text[] not null default '{}' check (cardinality(themes) <= 6),
  speaker jsonb not null default '{}' check (jsonb_typeof(speaker) = 'object'),
  voice smallint check (voice between 0 and 9),
  country text check (char_length(country) <= 80),
  retrieved_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '30 days'
);
create index on research.discussion_items(tenant_id, experiment_id);
create index on research.discussion_items(expires_at);
alter table research.discussion_items enable row level security;
alter table research.discussion_items force row level security;
create policy tenant_isolation on research.discussion_items
  using ((select app.is_platform()) or tenant_id = (select app.current_tenant()))
  with check ((select app.is_platform()) or tenant_id = (select app.current_tenant()));
create policy no_sales on research.discussion_items as restrictive for all
  using (not (select app.is_sales())) with check (not (select app.is_sales()));
create policy support_gate on research.discussion_items as restrictive for all to public
  using (not (select app.is_staff()) or app.support_open(tenant_id)) with check (not (select app.is_staff()));
grant select, insert, delete on research.discussion_items to proveandlaunch_app;

-- The summary of what people are saying for an experiment: country, places, counts and the distinct voices (label,
-- share, what they praise and criticise). Kept with the experiment; quotes are read from discussion_items while they last.
alter table research.experiments add column discussion jsonb check (discussion is null or jsonb_typeof(discussion) = 'object');
grant update (discussion) on research.experiments to proveandlaunch_app;

-- Reruns with an improvement (results page): each one remembers which improvement it tried, which focus group it used,
-- the estimate shown before running (to compare with what really happened), and the run it became. A marketing
-- member's rerun waits as 'requested' until the owner or a lead (never the person who asked) starts it.
create table research.reruns (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  base_id uuid not null references research.experiments(id),
  rank smallint not null check (rank between 1 and 10),
  lever text check (lever in ('message','offer','price','feature','audience','timing')),
  change text not null check (char_length(change) between 1 and 300),
  proposal text check (char_length(proposal) <= 600),
  group_choice text not null check (group_choice in ('same','new','saved')),
  group_from uuid references research.experiments(id),
  forecast jsonb not null check (jsonb_typeof(forecast) = 'object'),
  credits integer not null default 0 check (credits >= 0),
  status text not null default 'requested' check (status in ('requested','started','declined')),
  experiment_id uuid references research.experiments(id),
  requested_by uuid not null references identity.users(id),
  decided_by uuid references identity.users(id),
  created_at timestamptz not null default now(),
  decided_at timestamptz,
  check (group_choice <> 'saved' or group_from is not null),
  check (status <> 'started' or experiment_id is not null)
);
create index on research.reruns(tenant_id, base_id);
create index on research.reruns(tenant_id, status) where status = 'started';
alter table research.reruns enable row level security;
alter table research.reruns force row level security;
create policy tenant_isolation on research.reruns
  using ((select app.is_platform()) or tenant_id = (select app.current_tenant()))
  with check ((select app.is_platform()) or tenant_id = (select app.current_tenant()));
create policy no_sales on research.reruns as restrictive for all
  using (not (select app.is_sales())) with check (not (select app.is_sales()));
create policy support_gate on research.reruns as restrictive for all to public
  using (not (select app.is_staff()) or app.support_open(tenant_id)) with check (not (select app.is_staff()));
grant select, insert on research.reruns to proveandlaunch_app;
grant update (status, experiment_id, credits, decided_by, decided_at) on research.reruns to proveandlaunch_app;
