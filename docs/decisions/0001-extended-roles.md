# 0001: Extended roles

**Date:** 2026-12-07 · **Status:** accepted (owner: "go ahead" on keeping `main`'s role names) · **Migration:** `0072_extended_roles.sql`

## Context
`main` had five roles: super admin, owner, marketing lead, marketing member and sales (the CMO role became the Marketing department in `0034`/`0036`). AUTOPILOT.md and docs/agents-interface-design.md need department heads, research, sales managers and front-desk staff.

## Decision
| Role | Label | Can open |
|---|---|---|
| `super_admin` | Platform staff | The console (unchanged) |
| `owner` | Owner | Everything in the business (unchanged) |
| `co_admin_sales` | Co-admin · Sales | Sales app with every seller's work, invoices, playbooks |
| `sales_manager` | Sales manager | Sales app with every seller's work, invoices, playbooks |
| `sales` | Sales | Sales app, own work only (unchanged) |
| `marketing_lead` | Marketing lead | Marketing and research, approvals (unchanged; the marketing co-admin) |
| `marketing_member` | Marketing member | Marketing and research (unchanged) |
| `co_admin_research` | Co-admin · Research | Research in the marketing app, approves research rounds |
| `research` | Research | Research in the marketing app, no approvals |
| `front_desk` | Front desk | Nothing yet but sign-in; its workspace comes with the agents (task 17) |

- **Existing names stay.** Renaming `marketing_lead` / `sales` would touch data, audit history and much of the code for no gain.
- **The database decides department access, not only the app.** `main` separates departments with deny-lists (`no_sales`, `no_marketing` restrictive policies), so a role on neither list would see everything in its business. `0072` puts every role on a side: `app.is_sales()` is the sales side (rep, manager, sales co-admin, front desk) and `app.is_marketing()` the research and marketing side (marketing roles, research roles, front desk). Front desk is on both, so it sees neither.
- **Team versus own work.** A new `app.is_sales_rep()` keeps reps to their own leads, activities, suggestions, meetings, calls, recordings, texts, dials and follow-ups. Managers and the sales co-admin see the team's. Personal items (phone login, notifications, inbox "done" marks, personal autopilot settings) stay personal for everyone on the sales side. In the app the same split is `sales.team` / `seesTeam`, while `isOwner` stays for owner-only actions (company autopilot, reassigning, company sequences, ads, voiding others' invoices).
- **Role rules are unchanged.** Nobody changes their own role; only owners give business roles (all except owner); only ProveAndLaunch makes owners. The database triggers (`guard_role_change`, `guard_user_insert`) enforce this too.
- **No specialist role yet.** A second platform role with nothing to open is where the old branch's S-001 and S-004 came from. It lands with the specialist console (task 17), with its own signed context, never `super_admin`'s.

## Consequences
- Co-admins don't yet see the team page; that comes with the business-level work (task 5).
- Research roles land on `/marketing/research`; marketing-only pages still refuse them on the server.
- **Reversing:** the migration header lists what to restore; it only works while nobody holds a new role.
- Tests: `tests/db/extended-roles.test.ts` (database), `products/launch/tests/sales/extended-roles.test.ts` (sales module), and the full matrix in `platform/tests/identity/permissions.test.ts`.

> 22 Dec 2026: one person can hold several of these roles at once, see [0007](0007-switches-at-every-level.md).
