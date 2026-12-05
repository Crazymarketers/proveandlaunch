-- The Mesa engine joins the research engine list (super admin console: on/off, pinned version, health).
-- Numbered 0050: 0049 belongs to PR 52; merge order 50 → 52 → 53. Check main for new numbers before merge.
-- Engines without an adapter yet are listed in ENGINE-REGISTRY.json only; each gets its row here when its adapter lands.
insert into research.engines(key, name, pinned_version) values ('mesa', 'Mesa', '3.5.4 e5c316c')
  on conflict (key) do nothing;
