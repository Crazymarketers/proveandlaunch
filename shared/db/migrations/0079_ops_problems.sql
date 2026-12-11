-- The problem list behind the automatic bug fixer (ops module, design: watch/2026-12-05-error-cost-watch-design.md).
--
-- * ops.problems: one row per distinct error (a fingerprint of where it happened, its type and its cleaned message),
--   with a count, first and last seen, how it was sorted (Claude can fix / needs a person / just watch) and how far a
--   fix has got. Messages are cleaned before they are stored: no emails, phone numbers, keys, tokens, ids, query
--   strings or business names. Platform-only: businesses never see it.
-- * The fixer reaches it only through /api/ops/feed with its own token; people see it on Console → System health.
-- * admin.security_alerts gains two kinds so the existing Slack/email sender tells the super admin about error spikes
--   and about every fix the fixer put live (or rolled back).
--
-- Numbered 0079 to stay clear of 0066–0078 on open pull requests. Additive only: safe to apply before the code ships.

create schema if not exists ops;
grant usage on schema ops to proveandlaunch_app;

create table ops.problems (
  id uuid primary key default gen_random_uuid(),
  fingerprint text not null unique check (fingerprint ~ '^[0-9a-f]{64}$'),
  source text not null check (source in ('server','job','browser')),
  area text not null check (length(area) <= 200),
  error_type text not null check (length(error_type) <= 100),
  message text not null check (length(message) <= 500),
  stack text check (length(stack) <= 2000),
  sort text not null check (sort in ('claude_fix','needs_you','watch')),
  status text not null default 'open' check (status in ('open','fixing','pr_opened','fix_merged','fixed','not_a_bug','needs_person','ignored')),
  count integer not null default 1 check (count >= 1),
  hour_started timestamptz not null default now(),
  hour_count integer not null default 1,
  day_started timestamptz not null default now(),
  day_count integer not null default 1,
  regressions integer not null default 0,
  first_seen timestamptz not null default now(),
  last_seen timestamptz not null default now(),
  fix_pr integer check (fix_pr > 0),
  fix_note text check (length(fix_note) <= 300),
  fix_merged_at timestamptz,
  status_changed_at timestamptz not null default now()
);
create index problems_open_idx on ops.problems (status, sort, count desc);

alter table ops.problems enable row level security;
alter table ops.problems force row level security;
create policy platform_only on ops.problems using ((select app.is_platform())) with check ((select app.is_platform()));
grant select, insert, update on ops.problems to proveandlaunch_app;

alter table admin.security_alerts drop constraint if exists security_alerts_kind_check;
alter table admin.security_alerts add constraint security_alerts_kind_check
  check (kind in ('unusual_login','mass_export','failed_permission_check','key_leak','brute_force','privacy_deadline','email_delivery','research_failure','app_error','auto_fix'));
