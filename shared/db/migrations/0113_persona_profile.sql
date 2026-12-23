-- Fuller personas (finding IND-014, docs/industry/research/RULES.md, 2026-12-21).
--
-- Research practice gives each persona their part in the buying decision (decides, uses, influences, doubts), what sets
-- them looking, how they judge options, what they use today and where they find out, and says which of those are
-- assumptions. research.personas.profile holds them as one JSON object, checked by PersonaProfileSchema
-- (products/prove/research/types.ts) on every write; it is JSON because engines and screens read it whole, never filter on it.
--
-- Existing personas get '{}', which reads as an empty profile; nothing about them changes.
--
-- Numbered 0113, after 0112. Main ends at 0091 and open pull requests hold 0092 to 0106; renumber at merge if needed.
-- A constant default on a new column is catalog-only in Postgres 16 (no table rewrite).
-- Undo: revoke update (profile) on research.personas from proveandlaunch_app; alter table research.personas drop column profile;
alter table research.personas add column profile jsonb not null default '{}' check (jsonb_typeof(profile) = 'object');
-- The app may update only listed columns of research.personas (0037), so the new one is granted the same way.
grant update (profile) on research.personas to proveandlaunch_app;
