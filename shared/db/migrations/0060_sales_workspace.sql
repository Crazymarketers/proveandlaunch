-- The sales workspace screens from the 62-screen handoff that weren't built yet (Autopilot, Sales Floor, Inbox,
-- Conversations, Meetings, Follow-up sequences). Additive only: new columns, tables and wider checks. Nothing is dropped
-- or renamed. Every table carries tenant_id with row-level security, the database keeps a salesperson to their own
-- work (as 0031 does), and marketing roles never read individual sales work (as 0036 does).

-- ======================= Autopilot (approval only: a person approves every email and text) =======================

-- More kinds of prepared work wait for a person. Earlier kinds are all kept.
alter table ai.suggestions drop constraint suggestions_kind_check;
alter table ai.suggestions add constraint suggestions_kind_check
  check (kind in ('brief','follow_up','summary','call_summary','reply','sms','meeting','stage','reassign'));
-- Why Autopilot prepared it, in one line the person can check ("No reply to your email for 2 days").
alter table ai.suggestions add column why text check (length(why) <= 300);
-- A job never queues the same piece of work twice (e.g. "stage:<lead>:meeting").
alter table ai.suggestions add column dedupe text check (length(dedupe) <= 200);
create unique index suggestions_dedupe_once on ai.suggestions(tenant_id, dedupe) where dedupe is not null;
create index on ai.suggestions(tenant_id, status, created_at desc);

-- The business's Autopilot: paused or running, the company ceiling per action, guardrail limits, optional rules and
-- the follow-up presets the owner publishes. Only the owner changes it (checked in code with assertCan).
create table ai.autopilot (
  tenant_id uuid primary key references identity.tenants(id),
  paused boolean not null default false,
  autonomy jsonb not null default '{}',
  limits jsonb not null default '{}',
  rules jsonb not null default '{}',
  presets jsonb not null default '[]',
  updated_by uuid references identity.users(id),
  updated_at timestamptz not null default now()
);

-- Each person's own choices: less autonomy than the company ceiling, and their daily digest.
create table ai.autopilot_people (
  tenant_id uuid not null references identity.tenants(id),
  user_id uuid not null references identity.users(id),
  autonomy jsonb not null default '{}',
  digest jsonb not null default '{}',
  updated_at timestamptz not null default now(),
  primary key (tenant_id, user_id)
);

-- "Follow up automatically until they reply" on one lead: how many touches, how far apart, in what tone. Each touch
-- is drafted when it's due and waits for the rep's approval. It stops on a reply, a booked meeting or an opt-out.
create table ai.auto_followups (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references identity.tenants(id),
  lead_id uuid not null references sales.leads(id) on delete cascade,
  user_id uuid not null references identity.users(id),
  preset text not null check (length(preset) between 1 and 60),
  touches int not null check (touches between 1 and 10),
  gap_days int not null check (gap_days between 1 and 60),
  tone text not null check (length(tone) <= 30),
  channel text not null check (length(channel) <= 40),
  length text not null check (length(length) <= 20),
  sent int not null default 0 check (sent >= 0),
  next_at timestamptz not null,
  status text not null default 'active' check (status in ('active','stopped','finished')),
  stop_reason text check (length(stop_reason) <= 120),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index auto_followups_one_active on ai.auto_followups(tenant_id, lead_id) where status = 'active';
create index on ai.auto_followups(status, next_at) where status = 'active';

do $$
declare t text;
begin
  foreach t in array array['ai.autopilot','ai.autopilot_people','ai.auto_followups'] loop
    execute format('alter table %s enable row level security', t);
    execute format('alter table %s force row level security', t);
    execute format('create policy tenant_isolation on %s using (app.is_platform() or tenant_id = app.current_tenant()) with check (app.is_platform() or tenant_id = app.current_tenant())', t);
    execute format('create policy no_marketing on %s as restrictive for all using (not app.is_marketing()) with check (not app.is_marketing())', t);
    execute format('grant select, insert, update on %s to proveandlaunch_app', t);
  end loop;
end $$;

-- A salesperson sees and changes only their own row and their own leads' follow-ups.
create policy sales_own_autopilot_people on ai.autopilot_people as restrictive for all
  using (not app.is_sales() or user_id = app.current_user_id())
  with check (not app.is_sales() or user_id = app.current_user_id());
create policy sales_own_auto_followups on ai.auto_followups as restrictive for all
  using (not app.is_sales() or lead_id in (select id from sales.leads))
  with check (not app.is_sales() or lead_id in (select id from sales.leads));
-- Salespeople read the company Autopilot (to see the ceiling) but never change it.
create policy sales_read_autopilot on ai.autopilot as restrictive for all
  using (tenant_id = app.current_tenant()) with check (not app.is_sales());

-- ======================= SMS consent, recorded per lead =======================
-- Texts from the new screens (Sales Floor, Inbox, Autopilot) go only to people who agreed to texts. The rep records
-- the yes (on a call, in a reply) and when; clearing it is the same as never having had it. A STOP still opts them out
-- everywhere through the shared opt-out list, whatever this says.
alter table sales.leads add column sms_consent_at timestamptz;
alter table sales.leads add column sms_consent_by uuid references identity.users(id);

-- ======================= Inbox (3.7, 3.8) =======================
-- The first 2,000 characters of each email a person sends from their own mailbox, and of each reply they get, so the
-- Inbox can show the conversation. Encrypted with the business's own key (like texts and transcripts) and bound to the
-- row; still visible only to the person whose mailbox it is (own_mailbox_messages), and deleted with the row after 180 days.
alter table integrations.mailbox_messages add column snippet_ct text check (snippet_ct is null or length(snippet_ct) <= 8000);

-- A reply someone has dealt with ("Mark as done"). Per business; the activity is the reply on the lead's timeline.
create table sales.inbox_done (
  tenant_id uuid not null references identity.tenants(id),
  activity_id bigint not null references sales.activities(id) on delete cascade,
  user_id uuid not null references identity.users(id),
  done_at timestamptz not null default now(),
  primary key (tenant_id, activity_id)
);
alter table sales.inbox_done enable row level security;
alter table sales.inbox_done force row level security;
create policy tenant_isolation on sales.inbox_done using (app.is_platform() or tenant_id = app.current_tenant()) with check (app.is_platform() or tenant_id = app.current_tenant());
create policy no_marketing on sales.inbox_done as restrictive for all using (not app.is_marketing()) with check (not app.is_marketing());
-- A salesperson marks only replies on leads they can see.
create policy sales_own_inbox_done on sales.inbox_done as restrictive for all
  using (not app.is_sales() or activity_id in (select id from sales.activities))
  with check (not app.is_sales() or (user_id = app.current_user_id() and activity_id in (select id from sales.activities)));
grant select, insert, delete on sales.inbox_done to proveandlaunch_app;

-- ======================= Meetings (3.12, 3.13) =======================
-- How a meeting went, logged by the person who held it (or the owner): it feeds the outcome ledger and the show rate.
-- What the buyer said is tagged on the lead's timeline as usual (sales.activities.outcome).
alter table sales.meetings add column outcome text check (outcome in ('went_well','needs_follow_up','not_a_fit','no_show'));
alter table sales.meetings add column outcome_at timestamptz;
alter table sales.meetings add column outcome_by uuid references identity.users(id);
alter table sales.meetings add column reminded_at timestamptz;

-- ======================= Follow-up sequences (3.14, 3.15) =======================
-- Steps are written to the business's own email sequencer. With no sequencer connected the screens run on the demo
-- sequencer, and this table keeps each business's demo sequences and their steps (fictional, nothing is ever sent), so
-- the editor can be tried for real. Only the owner changes them (checked in code with assertCan, and here).
create table integrations.demo_sequences (
  tenant_id uuid not null references identity.tenants(id),
  sequence_id text not null check (sequence_id ~ '^demo-[a-z0-9-]{1,60}$'),
  name text not null check (length(name) between 1 and 120),
  active boolean not null default true,
  steps jsonb not null default '[]' check (jsonb_typeof(steps) = 'array' and jsonb_array_length(steps) <= 12 and length(steps::text) <= 40000),
  updated_by uuid not null references identity.users(id),
  updated_at timestamptz not null default now(),
  primary key (tenant_id, sequence_id)
);
alter table integrations.demo_sequences enable row level security;
alter table integrations.demo_sequences force row level security;
create policy tenant_isolation on integrations.demo_sequences using (app.is_platform() or tenant_id = app.current_tenant()) with check (app.is_platform() or tenant_id = app.current_tenant());
create policy no_marketing on integrations.demo_sequences as restrictive for all using (not app.is_marketing()) with check (not app.is_marketing());
-- Salespeople read the business's sequences but never change them.
create policy sales_no_insert_demo_sequences on integrations.demo_sequences as restrictive for insert with check (not app.is_sales());
create policy sales_no_update_demo_sequences on integrations.demo_sequences as restrictive for update using (not app.is_sales()) with check (not app.is_sales());
grant select, insert, update on integrations.demo_sequences to proveandlaunch_app;

-- ======================= My profile (3.16) =======================
-- Each person's own details, working hours, email signature and notification choices. Only that person reads or
-- changes their row (own_profile); the owner manages people on Team & roles, not here.
create table identity.user_profiles (
  user_id uuid primary key references identity.users(id) on delete cascade,
  tenant_id uuid not null references identity.tenants(id),
  job_title text not null default '' check (length(job_title) <= 80),
  phone text not null default '' check (length(phone) <= 30),
  time_zone text not null default 'UTC' check (length(time_zone) between 1 and 60),
  work_start time not null default '09:00',
  work_end time not null default '17:00',
  signature text not null default '' check (length(signature) <= 600),
  notify jsonb not null default '{}' check (jsonb_typeof(notify) = 'object' and length(notify::text) <= 2000),
  updated_at timestamptz not null default now(),
  constraint user_profiles_hours check (work_end > work_start)
);
alter table identity.user_profiles enable row level security;
alter table identity.user_profiles force row level security;
create policy tenant_isolation on identity.user_profiles using (app.is_platform() or tenant_id = app.current_tenant()) with check (app.is_platform() or tenant_id = app.current_tenant());
create policy own_profile on identity.user_profiles as restrictive for all using (app.is_platform() or user_id = app.current_user_id()) with check (app.is_platform() or user_id = app.current_user_id());
grant select, insert, update on identity.user_profiles to proveandlaunch_app;
