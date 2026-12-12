-- The AI layer's feedback loop (docs/ai-layer-map.md R6, approved by the owner 2026-12-12).
--
-- learning.ai_decisions: one row each time a person approves, edits or rejects AI work, whichever product it came from
-- (the sales assistant, Autopilot, a marketing approval, an agent's hand-off). Learning fills it from events
-- (ai.draft_approved, ai.draft_rejected, marketing.approval_decided, approval.decided) and counts accept / edit / reject
-- per source and purpose, so the business can see which AI work people trust and earned autonomy can read it later.
--
-- Ids and labels only: no lead, person, wording or experiment. event_id makes a redelivered event change nothing.
-- RLS as every learning table: own business only, salespeople can't read it, platform staff only with an open
-- support session.
--
-- Numbered 0083: 0082 is the last on main. Additive only: safe to apply before the code ships.
-- Undo: drop table learning.ai_decisions;

create table learning.ai_decisions (
  id bigserial primary key,
  tenant_id uuid not null references identity.tenants(id),
  event_id bigint not null,
  source text not null check (source in ('assistant','autopilot','marketing','agents')),
  purpose text not null check (purpose ~ '^[a-z_]{1,40}$'),
  decision text not null check (decision in ('approved','edited','rejected')),
  at timestamptz not null,
  unique (tenant_id, event_id)
);
-- The owner's view groups by source and purpose over a recent window.
create index on learning.ai_decisions(tenant_id, at desc);

alter table learning.ai_decisions enable row level security;
alter table learning.ai_decisions force row level security;
create policy tenant_isolation on learning.ai_decisions
  using ((select app.is_platform()) or tenant_id = (select app.current_tenant()))
  with check ((select app.is_platform()) or tenant_id = (select app.current_tenant()));
create policy no_sales on learning.ai_decisions as restrictive for all
  using (not (select app.is_sales())) with check (not (select app.is_sales()));
create policy support_gate on learning.ai_decisions as restrictive for all to public
  using (not (select app.is_staff()) or app.support_open(tenant_id)) with check (not (select app.is_staff()));

-- Append-only from the app: decisions are facts, never edited.
grant select, insert on learning.ai_decisions to proveandlaunch_app;
grant usage on sequence learning.ai_decisions_id_seq to proveandlaunch_app;
