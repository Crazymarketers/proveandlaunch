# 0001: Extended roles

**Date:** 2026-12-07 · **Status:** accepted (owner approved the autopilot recommendation) · **Migration:** `0014_extended_roles.sql`

## Context
The first build had four roles: super admin, owner, CMO and sales. AUTOPILOT.md and docs/agents-interface-design.md need more: department heads (co-admins), research and marketing members, sales managers and reps, front-desk staff at agents-only clients, and specialists who look after clients' agents.

## Decision
| Role | Where | Can open |
|---|---|---|
| `super_admin` | Platform (no business) | The console |
| `specialist` | Platform (no business) | Specialist console (task 17). No data access until client assignments exist |
| `owner` | Business | Everything in the business |
| `co_admin_research` / `co_admin_marketing` / `co_admin_sales` | Business | Their department, team (read only), agents for their department |
| `research` | Business | Research |
| `marketing` | Business | Marketing |
| `sales_manager` | Business | Sales, every seller's leads |
| `sales_rep` | Business | Sales, their own leads |
| `front_desk` | Business | Front desk (agents' hand-offs and approvals) |

- **A co-admin's department is part of the role name.** The permission table stays a static lookup, and the session and signed database context need no new field.
- **`cmo` becomes `co_admin_marketing`** and keeps research access, since the CMO role had it. **`sales` becomes `sales_rep`.**
- **Role rules are unchanged in spirit.** Nobody changes their own role, which is enforced in the app and by a database trigger. Owners assign every business role except owner, and only the super admin assigns owners. Platform staff are never made through role assignment. Co-admins can see the team but not manage it.
- **MFA is required for super admins, specialists and owners.**
- **`app.is_platform()` stays super-admin only**, so a specialist can never bypass row-level security.
- The full permission matrix lives in `modules/identity/permissions.ts`, and `tests/identity/permissions.test.ts` writes it out in full.

## Consequences
- Old audit rows keep `cmo` and `sales`, and the app labels them "Co-admin · Marketing" and "Sales rep".
- **Reversing:** the migration header gives the SQL, which only works while nobody holds a role with no old equivalent.
- **Still to come:** the team-page role picker and role changes (task 5), the specialist console and client assignments (task 17), and the marketing and front-desk workspaces (tasks 13 and 17).
