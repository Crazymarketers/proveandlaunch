# Autopilot progress

## Waiting on the owner
- [ ] Brand spelling: the app says "ProveAndLaunch", AUTOPILOT.md says "Prove and Launch". Kept as in the app until you choose.
- [ ] Merge the Step 0 PR when happy. Merging to `main` deploys production (Workers Builds), so Claude never merges it.

## Standing rules (owner, 2026-12-07)
- Ask before anything that costs money or can't be undone.
- Never deploy to production without the owner's yes. Staging deploys are free to do. Merging to `main` counts as a production deploy.
- Hosting is Cloudflare (OpenNext + Hyperdrive), not Vercel: read every Vercel step in the docs as the wrangler equivalent.
- Provider keys: created in the owner's Chrome with Claude in Chrome, pasted into staging Console > Integrations, checked until green. Only the status goes in docs/key-registry.csv.

## Decisions (owner approved, 2026-12-07)
1. The four stale doc edits (master-build-agent, build-plan, design-brief, integration-rulebook) are restored to the committed versions.
2. Keep the existing design (tokens, fonts, components); change only the frame (top bar, left rail, spaces).
3. Extended roles land as one change with permission tests, before the frame.
4. One branch and PR per task, merged once all tests pass and it's on staging.
5. Mac notifications are fine. Email the owner only via Resend once it's green. Gmail is read-only, for provider codes only.
7. (2026-12-07) Extended roles keep `main`'s names (marketing_lead, marketing_member, sales) and add the missing ones. The specialist role waits for its console (task 17). See docs/decisions/0001-extended-roles.md.
6. (2026-12-07, after finding local `main` was 295 commits stale) Rebuild all autopilot work on `origin/main`; wipe the staging database and apply `main`'s migrations; re-audit the task list against `main`. The old PRs #73 and #74 are superseded.

## Step 0: Setup (branch `chore/autopilot-setup-v2`, from `origin/main` 5d5e49f)
- [x] Autopilot brief, standards, role files and specs carried over from the old branch.
- [x] `npm run db:start` (local Postgres 16 in Docker on 127.0.0.1:54329); `main`'s own `db:up` / `db:migrate` / `db:seed` unchanged. Local dev database rebuilt on `main`'s 60 migrations.
- [x] Playwright + pixelmatch; `npm run test:e2e` with desktop (1280) and phone (375) projects and smoke tests; dev server for e2e on :3100 (3000 is taken locally). Vitest ignores `e2e/`.
- [x] `wrangler.jsonc` `env.staging`: Worker `proveandlaunch-staging`, own Hyperdrive, own rate-limit namespaces (2001/2002, so staging never eats production's limits), own R2 bucket `proveandlaunch-staging-ad-images` (90-day delete rule), cron and vars. `npm run cf:deploy:staging`. `cf:deploy` is untouched.
- [x] Supabase staging project `proveandlaunch-staging` (ref bugsruyfakkbgjojgyqf, us-west-2, free plan), created in Chrome. Its password, API keys and all staging secrets live only in `.env.local` under `STAGING_` names.
- [x] `scripts/supabase-bootstrap.ts` + `bootstrap({ existingDatabase: true })`: sets up `proveandlaunch_owner` and `proveandlaunch_app` in Supabase's `postgres` database. Re-runnable (Postgres 16+ refuses a SUPERUSER clause from Supabase's non-superuser admin).
- [x] Staging database wiped (`DROP OWNED BY proveandlaunch_owner`, app objects only) and rebuilt on `main`'s migrations 0001–0065; demo data seeded (5 fictional businesses). App role checked: not superuser, no RLS bypass, owns nothing, sees 0 users without a tenant context.
- [x] Staging secrets: CONTEXT_SIGNING_KEY, MFA_ENCRYPTION_KEY, VAULT_ENCRYPTION_KEY, CONNECTIONS_ENCRYPTION_KEY, RECORDINGS_ENCRYPTION_KEY, JOBS_SECRET.
- [x] Deployed to https://proveandlaunch-staging.ajibola-2bb.workers.dev from this branch. `/api/jobs/run`: 401 without the secret, `done: 1, failed: 0` with it (database reached through Hyperdrive).

Verified: typecheck, lint (2 warnings already on `main`), vitest 2306 passed / 19 skipped, Playwright smoke 6/6 locally and 6/6 against staging.

## Task audit against `main` (2026-12-07)
| # | Task | Status on `main` | Notes |
|---|---|---|---|
| 1 | Rename to Prove and Launch | Done | User-facing spelling is "ProveAndLaunch"; AUTOPILOT says "Prove and Launch". Owner to pick one. |
| 2 | Extended roles + steady frame | Missing | Roles today: super_admin, owner, marketing_lead, marketing_member, sales. Four separate shells; BizShell has 8 nav items. Extended roles must build on the marketing roles from `0034`/`0036`. |
| 3 | Product entitlements on the server | Missing | `tenants.products` exists but nothing gates on it. |
| 4 | Super admin | Done | `app/console/*`. |
| 5 | Business level | Partial | No "What are you here for?" step. |
| 6 | Sales spaces | Done | `app/sales/*`. |
| 7 | Integrations foundation | Done | Registry, runtime, ledger, webhooks, breakers, per-provider key check (`0048`). |
| 8 | Apollo, Lusha, TheirStack, Treg | Done | |
| 9 | Saleshandy | Done | |
| 10 | Voice engine, Telnyx, RingCentral | Partial | Retell (voice engine) has a key check but no adapter. |
| 11 | Calendars, Stripe, Resend | Done | |
| 12–14 | Research engines, marketing results, learning loop | Done | |
| 15–21 | Agents | Missing | Only a catalogue of agent tools with key checks (`0065`). |
| 22 | Scaling and cost | Partial | No load test or model tiering. |
| 23 | Full E2E suite | Missing | Smoke tests only (this PR). |
| 24 | Security and tenant isolation | Partial | Tests and reviews exist; no ASVS L2 audit. |
| 25 | Final report | Missing | |

## Task 2a: Extended roles (branch `feat/extended-roles-v2`, stacked on Step 0)
- [x] Migration `0072_extended_roles.sql`: co_admin_sales, co_admin_research, research, sales_manager, front_desk. Every role placed on a department side of the database deny-lists; `app.is_sales_rep()` keeps reps to their own work while managers see the team's; personal items stay personal; invoicing open to every seller; owners create logins for every business role.
- [x] `permissions.ts`: roles, labels, `ROLE_SUMMARY`, `ASSIGNABLE_ROLES`, `isSeller` / `sellsHere` / `isResearch`, new `sales.team` permission. Pickers (team invite, member role, console create login) read the one list.
- [x] Sales and AI modules: `seesTeam` for team views, `isOwner` kept for owner-only actions. Sales pages show the whole team to managers. Research roles land in `/marketing/research`; marketing pages still refuse them.
- [x] Tests first: `tests/db/extended-roles.test.ts` (34, fail without the migration), `products/launch/tests/sales/extended-roles.test.ts` (9), full matrix for 10 roles in `platform/tests/identity/permissions.test.ts`.
- S-001 to S-004 from the old branch don't apply to the rebuild (logged as cannot-reproduce, with why).
- [x] Security review (2026-12-08): go, with S-005 to S-009. Owner approved the fixes; done in `0073_extended_roles_hardening.sql` and the app: ads need the marketing workspace, research roles see only their own over-budget requests, only the owner moves a lead, prospects are sales-side only, and marketing-only pages give research roles a 403. Testing turned up S-010 (research over-budget runs failed), also fixed. Tests: `tests/db/extended-roles-hardening.test.ts` (23) and `tests/security/marketing-pages.test.ts` (9), all failing without the fixes.

Next up: the steady frame (task 2b), then 3, 5, 10, 15–21, 22–25.

Notes from the audit that change how later steps work:
- Provider keys entered in Console > Integrations go into the encrypted vault, not env vars. The Chrome key flow fits that: paste on the staging Integrations page and press Check. Only Stripe, Anthropic, OAuth client IDs and `*_ADAPTER=live` flags are env vars.
- Gmail, Outlook and company-mail providers have no key check of their own yet.
- The vault path still hardcodes `/production/` (F-001).
