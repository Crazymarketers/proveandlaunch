# Findings

Statuses: `needs-approval`, `approved`, `auto-fix`, `fixed-awaiting-retest`, `verified`, `blocked`, `cannot-reproduce`, `rejected`. Prefixes: F- (QA), D- (design), UX- (usage), S- (security).

| ID | Found by | Severity | Status | Area / role | Summary | Date |
|---|---|---|---|---|---|---|
| F-001 | autopilot | Minor | auto-fix | Console / integrations | Vault reference path hardcodes `/production/` (modules/admin/commands.ts:429,470,582; shared/db/seed.ts:124), so staging keys are labelled production. Use APP_ENV. | 2026-12-07 |
