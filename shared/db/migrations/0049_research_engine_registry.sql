-- The Mesa engine joins the research engine list (super admin console: on/off, pinned version, health).
-- Numbered 0049: 0047 is taken by two open PRs (payments, provider key checks) and 0048 is left for whichever renumbers.
-- Engines without an adapter yet are listed in ENGINE-REGISTRY.json only; each gets its row here when its adapter lands.
insert into research.engines(key, name, pinned_version) values ('mesa', 'Mesa', '3.5.4 e5c316c')
  on conflict (key) do nothing;
