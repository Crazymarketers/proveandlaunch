-- 0117: where an ad runs and what kind of ad it is (finding IND-016, docs/industry/marketing/RULES.md).
--
-- Why: a Nigerian ad must carry its ARCON vetting approval before it is exposed (ARCON Act 2022), and housing,
-- employment, credit and political ads are special categories on the ad platforms (political ads are not run in the EU
-- at all). The launch now records the countries it is shown in, its category and the ARCON approval number, so the
-- checks in products/launch/ads/launches.ts have something to hold on to and the record shows what was declared.
--
-- Older launches get an empty country list and category 'none': they were recorded before the question was asked.
-- The app may insert these columns (it already has insert on the table) but never update them: a launch's declaration
-- is fixed once it is recorded, like the rest of the row.
--
-- Undo: alter table ads.launches drop column countries, drop column category, drop column arcon_ref;

alter table ads.launches
  add column countries text[] not null default '{}'
    check (cardinality(countries) <= 20 and array_to_string(countries, ',') ~ '^([A-Z]{2}(,[A-Z]{2})*)?$'),
  add column category text not null default 'none'
    check (category in ('none', 'housing', 'employment', 'financial', 'politics')),
  add column arcon_ref text check (arcon_ref is null or length(arcon_ref) between 1 and 60);
