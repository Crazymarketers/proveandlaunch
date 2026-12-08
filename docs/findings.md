# Findings

Statuses: `needs-approval`, `approved`, `auto-fix`, `fixed-awaiting-retest`, `verified`, `blocked`, `cannot-reproduce`, `rejected`. Prefixes: F- (QA), D- (design), UX- (usage), S- (security).

| ID | Found by | Severity | Status | Area / role | Summary | Date |
|---|---|---|---|---|---|---|
| F-001 | autopilot | Minor | auto-fix | Super admin / integrations | Vault reference path hardcodes `/production/` in setProviderKey, so staging keys are labelled production. Use APP_ENV. | 2026-12-07 |
| F-002 | autopilot | Minor | auto-fix | Owner / Team | The team page runs `Dir.userEmail` for every person in a `Promise.all` on one transaction client (modules/business/overview.ts:57). pg logs a deprecation warning (it breaks in pg@9) and the Next dev overlay shows "1 Issue". Use one batched query. | 2026-12-07 |
| D-001 | autopilot | Minor | needs-approval | All roles / restricted panels | Restricted panels (e.g. /sales for non-sales roles) show the `.h1` title in `--muted` because `.empty` only resets `.h2` to ink. Passes AA (about 6.9:1), so it may be intended: design-guardian to confirm against the canvas before anyone changes it. Screenshot: docs/screens/autopilot/task02-sales-marketing-phone.png | 2026-12-07 |
| F-003 | autopilot | Minor | auto-fix | Platform / integrations runtime | The circuit breaker and rate-limit window compare the app clock (`now()` in modules/integrations/runtime.ts) with timestamps written by the database clock. With clock skew between Workers and Supabase, cool-downs and windows drift by the skew. Same root cause as the queue bug fixed on feat/extended-roles (jobs now use the database clock). Compute these in SQL too. | 2026-12-07 |
