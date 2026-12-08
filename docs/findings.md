# Findings

Statuses: `needs-approval`, `approved`, `auto-fix`, `fixed-awaiting-retest`, `verified`, `blocked`, `cannot-reproduce`, `rejected`. Prefixes: F- (QA), D- (design), UX- (usage), S- (security).

| ID | Found by | Severity | Status | Area / role | Summary | Date |
|---|---|---|---|---|---|---|
| F-001 | autopilot | Minor | auto-fix | Console / integrations | Vault reference path hardcodes `/production/` (modules/admin/commands.ts:429,470,582; shared/db/seed.ts:124), so staging keys are labelled production. Use APP_ENV. | 2026-12-07 |
| S-001 | security-officer | High | cannot-reproduce | Identity / specialist | (Old branch) withPlatform signed super_admin for specialists. The rebuilt roles add no specialist role; it comes with task 17 and its own context. | 2026-12-07 |
| S-002 | security-officer | Medium | cannot-reproduce | Identity / owners | (Old branch) Database didn't enforce "only the super admin assigns owners". `main`'s guard_role_change does; tests/db/extended-roles.test.ts covers it. | 2026-12-07 |
| S-003 | security-officer | Medium | cannot-reproduce | E2E seed | (Old branch) e2e-seed local-host guard could be bypassed. The seed isn't ported yet; when it is, it checks the real host and refuses staging and production. | 2026-12-07 |
| S-004 | security-officer | Low | cannot-reproduce | Identity / specialist | (Old branch) specialists could request a password reset. No specialist role on the rebuilt branch. | 2026-12-07 |
