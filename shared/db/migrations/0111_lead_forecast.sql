-- Forecast category and expected close date on leads (finding IND-009, docs/industry/sales/RULES.md, 2026-12-21).
--
-- Sales teams forecast every open deal as pipeline, best case, commit or omitted, with the date they expect it to close;
-- the owner's forecast is the sum by category. Leads had neither, so the owner could only see stages.
--
-- forecast: null means not forecast yet, which the dashboard counts as pipeline. close_on: a date, no time of day.
-- Speed to lead needs no column: it is read from sales.activities (no call, email, text or meeting since the lead came in).
--
-- Numbered 0111, after 0110 (call results). Main ends at 0091 and open pull requests hold 0092 to 0106; renumber at merge
-- if needed. Nullable columns with no default: catalog-only in Postgres 16, no rewrite.
-- Undo: alter table sales.leads drop constraint leads_forecast_valid, drop column forecast, drop column close_on;
alter table sales.leads add column forecast text, add column close_on date;
alter table sales.leads add constraint leads_forecast_valid check (forecast is null or forecast in ('pipeline','best_case','commit','omitted'));
