# ProveAndLaunch Build Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans (or superpowers:subagent-driven-development) to implement this plan task by task. Steps use checkboxes (`- [ ]`) for tracking.

**Goal:** a secure multi-tenant foundation, then the super admin console (Phase 1), the business level (Phase 2) and sales (Phase 3), matching the approved design.

**Architecture:** a modular monolith. One Next.js app and one deployment. Business logic lives in `modules/*`, each module owning its own Postgres schema and tables. Modules talk through typed events written to an outbox in the same transaction. Postgres row-level security enforces tenant isolation even if app code has a bug.

**Tech stack:** Next.js 16 (App Router, server actions), TypeScript (strict), Tailwind 4 plus the ported design CSS, Postgres 16 (Supabase in production) through `pg`, Argon2id in WebAssembly (`argon2id`), TOTP MFA (`otplib`), Zod and Vitest. Inngest (or a Postgres-backed queue) drains the outbox. Stripe comes in Phase 2. Hosting is Cloudflare Workers through OpenNext (`@opennextjs/cloudflare`), with Supabase Postgres behind Hyperdrive. See "Hosting on Cloudflare" below.

**Spec:** `docs/master-build-agent.md` (rules), `docs/design-handoff.md` and `docs/screens/` (design).

**Reading of "steps 2 to 6":** Step 2 is the foundation, step 3 the design system, step 4 Phase 1 (super admin), step 5 Phase 2 (business) and step 6 Phase 3 (sales).

## Global constraints

- Every tenant table has `tenant_id uuid not null` and `ENABLE` + `FORCE ROW LEVEL SECURITY`. Platform-only tables use an `app.is_platform()` policy.
- The app role is `proveandlaunch_app`: `LOGIN NOSUPERUSER NOBYPASSRLS`, and it is not the table owner. Migrations run as the owner role.
- Passwords are hashed with Argon2id (memoryCost 19456 KiB, timeCost 2, parallelism 1: the OWASP minimum), in WebAssembly so it runs on Workers. Hashes are standard PHC strings, so ones made by the earlier native library still verify. They are never logged.
- Sessions use an opaque 32-byte random token. Only its SHA-256 hash is stored. The cookie is `__Host-mf_session`, `HttpOnly; Secure; SameSite=Lax; Path=/`. Sessions last 8 hours at most and end after 30 minutes idle. "Log out everywhere" revokes all of a user's sessions.
- MFA (TOTP, 30s step, 6 digits) is required for `super_admin` and `owner`, and optional for `marketing_lead`, `marketing_member` and `sales`. TOTP secrets are encrypted with AES-256-GCM using `MFA_ENCRYPTION_KEY`.
- Login lockout: 5 failed attempts for one email within 15 minutes locks that email for 15 minutes. There is also a limit of 20 attempts per IP per 15 minutes. Passwords must be at least 12 characters and pass a breached-password check (HIBP k-anonymity, which can be switched off in tests).
- Roles are `super_admin | owner | marketing_lead | marketing_member | sales` (the CMO role was replaced by the Marketing department in migration 0034; see `docs/superpowers/plans/2026-12-04-marketing-department.md` and `platform/identity/permissions.ts` for the current matrix). A `super_admin` has `tenant_id = null`, and every other role has a tenant.
- Provider names appear only in `app/console/**`. Keys are never returned to the browser, only `••••` plus the last 4 characters.
- Every screen has five states: loading, empty, error, success and permission denied.
- Config comes from environment variables only (`.env.example`), with separate dev, staging and production values.

## Review focus

1. **A super admin's session reaching tenant data through a business route.** The business routes must still check membership, and must not trust platform RLS alone.
2. **A suspended or deleted business.** Its users can't sign in, and their existing sessions stop working on the next request.
3. **The last owner removing themselves or being demoted.** This is refused, so a business always keeps one owner.
4. **Case and whitespace in email** at sign-in and invite ("Ana@X.com " is the same as "ana@x.com"). Use `citext` and trim.
5. **A stale session after a role change.** The role is re-read from the database on every request, never cached in the cookie.

---

## Folder structure

```
app/                         Next.js routes, kept thin. They call module functions only.
  (auth)/staff-sign-in/      super admin sign-in + MFA
  (auth)/sign-in/            business users (Phase 2)
  console/                   super admin console (Phase 1)
  app/                       business and sales workspace (Phases 2–3)
components/ui/               design system (ported from the canvas)
styles/proveandlaunch.css          tokens and classes from docs/screens/design-css
modules/
  identity/                  users, sessions, passwords, MFA, invitations, permissions
  admin/                     businesses, platform overview, alerts, incidents, support access
  business/                  company settings, team, onboarding (Phase 2)
  sales/                     prospects, pipeline, calls, meetings, outcome tags (Phase 3)
  integrations/              provider ports, adapters (mock first), keys metadata, routing, call log
  ai/                        assistant ports, prompt-injection guards (Phase 3)
  billing/                   plans, credit ledger, Stripe adapter (Phase 2)
shared/
  db/                        pool, withTenant/withPlatform, migrations/*.sql, migrate.ts, seed.ts
  events/                    contracts.ts (typed event names and payloads), outbox.ts
  security/                  audit.ts, rate-limit.ts, crypto.ts, request-context.ts
tests/                       mirrors modules/ and shared/
```

Each module exposes `index.ts` (its public functions) and never imports another module's `repo.ts`.

## Database schema

Schemas match modules: `identity`, `admin`, `billing`, `integrations`, plus `platform` for audit and events. Helper functions live in `app` (`app.current_tenant()`, `app.current_user_id()`, `app.is_platform()`), which read `set_config('app.*', …, true)` values set by `withTenant` / `withPlatform`.

| Table | Key columns | RLS |
|---|---|---|
| `identity.tenants` | id, name, slug, industry, team_size, status (`active` / `suspended` / `deleted`), plan_id, seats, created_at, suspended_at, deleted_at. Here `id` is the tenant id. | platform: all · tenant: `id = current_tenant()` |
| `identity.users` | id, tenant_id (null only for super_admin), email citext unique, name, role, password_hash, mfa_secret_enc, mfa_enabled, status (`invited` / `active` / `disabled`), failed_attempts, locked_until, last_login_at | platform: all · tenant: own tenant |
| `identity.sessions` | id, tenant_id, user_id, token_hash, mfa_passed, ip, user_agent, created_at, last_seen_at, expires_at, revoked_at | platform: all · tenant: own tenant |
| `identity.invitations` | id, tenant_id, email, role, token_hash, invited_by, expires_at, accepted_at | tenant / platform |
| `identity.login_attempts` | id, tenant_id (nullable), email, ip, success, at | platform only. Written through a security-definer function. |
| `platform.audit_log` | id, tenant_id (nullable for platform actions), actor_user_id, actor_role, action, target_type, target_id, reason, ip, user_agent, metadata jsonb, at | platform: all · tenant: own rows · **insert only** (no UPDATE/DELETE grant) |
| `platform.events_outbox` | id, tenant_id, type, payload jsonb, created_at, published_at | insert by all contexts · read platform |
| `admin.plans` | id, name, price_cents, seats_included, credits_included, version, published_at | read: everyone signed in · write: platform |
| `admin.security_alerts` | id, tenant_id (nullable), kind, severity, summary, status, created_at, resolved_at, resolved_by, notified_at | platform only |
| `admin.incidents` | id, title, severity, status, started_at, resolved_at | platform only |
| `admin.incident_updates` | id, incident_id, body, author_id, at | platform only |
| `admin.support_access` | id, tenant_id, requested_by, reason, scope, status (`pending` / `granted` / `ended`), consent_by, expires_at | platform: all · tenant: own (the owner grants consent) |
| `billing.credit_ledger` | id, tenant_id, delta, reason, actor_user_id, created_at | platform: all · tenant: own (read) |
| `integrations.providers` | id, key, display_name, category, status, last_sync_at, last_error | platform only |
| `integrations.provider_keys` | id, provider_id, last4, vault_ref, created_at, rotate_by, revoked_at | platform only. No plaintext column exists. |
| `integrations.routing` | id, tenant_id, signals, contacts, verification, voice, ai (provider ids) | platform only (businesses never see provider names) |
| `integrations.provider_calls` | id, tenant_id, user_id, provider_id, operation, cost_cents, result, at | platform only |
| `integrations.tenant_connections` | id, tenant_id, provider_key, account_label, access_ct / refresh_ct (AES-256-GCM, `CONNECTIONS_ENCRYPTION_KEY`, bound to tenant + provider), expires_at, scopes, webhook_token_hash, webhook_secret_ct, status | tenant isolation. Tokens never leave the server; summaries carry no secret |
| `integrations.webhook_receipts` | provider_key, event_id (primary key: each provider event processed once), tenant_id, kind, outcome | platform only; claimed via `integrations.claim_webhook(...)` |
| `integrations.external_refs` | tenant_id, provider_key, external_id, entity (`lead` / `call` / `event`), our_id | tenant isolation |
| `integrations.records` | tenant_id, kind (`company` / `contact`), source, external_id, data (normalised model), email_hash / phone_hash (privacy fingerprints), retrieved_at, last_verified_at | tenant isolation; written only where `platform/integrations/terms.ts` allows keeping that provider's data |
| `integrations.lookup_ledger` | tenant_id, user_id, operation, subject_ref, provider_key, served_from (`provider` / `store` / `mock`), cost_cents, credits_charged, job_id, at | tenant isolation; append-only (select, insert) |
| `privacy.opt_outs` | id, tenant_id (who recorded it, nullable), kind (`email` / `phone`), hash (SHA-256 of `email:<address>`, `phone:+<full number>` when the country code is known, or `phone:<last 10 digits>`), loose_hash (a phone's last-10 fingerprint), precise (full-number entry; old and code-less entries are last-10, migration 0084), masked, source, note, created_by, created_at | platform only. Businesses call `privacy.opted_out_subjects(exact, loose)` and `privacy.record_opt_out_subject(...)` (`privacy.opted_out(hashes)` for stored last-10 fingerprints); the public page calls `privacy.public_request(...)` (10 per network address per hour) |
| `privacy.deletion_requests` | id, tenant_id (business that passed it on, nullable), hashes, masked, email / phone (kept only while open), channel, note, status (`open` / `done` / `cancelled`), received_at, due_at (+30 days), closed_at, closed_by, close_reason, result | platform: all · tenant: read and add own · close: platform only |
| `integrations.mail_messages` / `integrations.mail_events` | Platform email delivery log: provider email id, template (closed set), tenant_id (nullable), recipient fingerprint and domain, status; events from signed webhooks (bounce type, domain, time). No address or body. Kept 180 days | platform only |

Security-definer functions (owned by the migration role, `search_path` pinned, returning the minimum columns):

- `identity.login_lookup(email)` returns id, tenant_id, role, password_hash, mfa_enabled, status, locked_until, failed_attempts, tenant_status.
- `identity.session_lookup(token_hash)` returns session plus user plus tenant status.
- `identity.record_login_attempt(email, ip, success)` and `identity.recent_failures(email, ip, since)`.

## Events

Foundation and Phase 1: `business.created`, `business.updated`, `business.suspended`, `business.reactivated`, `business.deleted`, `business.restored`, `user.invited`, `user.joined`, `user.role_changed`, `user.removed`, `user.access_reset`, `session.revoked_all`, `mfa.enabled`, `plan.published`, `plan.changed`, `credits.adjusted`, `integration.status_changed`, `integration.key_rotated`, `routing.changed`, `security.alert_raised`, `security.alert_resolved`, `incident.opened`, `incident.updated`, `incident.resolved`, `support_access.requested`, `support_access.granted`, `support_access.ended`.

Integrations: `integration.connected`, `integration.disconnected`, `integration.connection_expired`, `call.completed`, `prospect.unsubscribed` (never the address).

Phase 3: `prospect_list.created`, `lead.created`, `call.logged`, `email.replied`, `meeting.booked`, `outcome.tagged`, `deal.won`, `deal.lost`.

Research → sales → learning loop (design: `docs/superpowers/specs/2026-12-04-research-sales-learning-loop.md`): `research.buyer_profile.approved` (targeting criteria and playbook seeds, never personal data), `prospect_list.drafted`, `prospect_list.approved`, `lead.stage_changed`, `sales.lead_signal` (ids and numbers, carries the experiment id), `sales.objection_heard` (the only free text: cleaned by sales, read only by learning), `ad.draft_created`, `ad.copy_approved`, `ad.results_reported`, `marketing.approval_decided`, `learning.manual_signal_recorded`, `learning.grounding_updated` (stays in the business), `learning.accuracy_updated`, `research.prediction_recorded`, `research.personas_refreshed`.

Privacy (Integration Rulebook 2, never personal data in a payload): `privacy.opted_out`, `privacy.opt_out_removed`, `privacy.deletion_requested`, `privacy.deletion_completed`, `privacy.deletion_cancelled`.

Later (research and ads): `idea.tested`, `ad.copy.drafted`, `ad.approved`, `ad.results.synced`.

Every event has `{ type, tenantId | null, actorUserId | null, occurredAt, payload }` and is typed in `shared/events/contracts.ts`.

## Permissions

`platform/identity/permissions.ts` exports `can(actor, permission, target?)` and `assertCan(...)`, which throws `ForbiddenError`.

| Permission | super_admin | owner | cmo | sales |
|---|---|---|---|---|
| `platform.console` / `business.manage_all` / `integrations.manage` / `plans.manage` / `audit.read_all` / `privacy.manage` | ✓ | | | |
| `business.read_own` | | ✓ | ✓ | ✓ |
| `business.settings` / `billing.manage` / `team.manage` / `audit.read_own` | | ✓ | | |
| `role.assign`: owner | ✓ | | | |
| `role.assign`: cmo / sales | | ✓ (own tenant) | | |
| `sales.workspace` | | ✓ | | ✓ |
| `research.workspace` (later) | | ✓ | ✓ | |

Hard rules: nobody assigns their own role, a business always keeps at least one owner, and cross-tenant targets are always forbidden (super admin aside).

---

## Step 2: Foundation (tests first)

### Task 2.1: Database, roles and RLS helpers
**Files:** `shared/db/migrations/0001_roles_and_helpers.sql`, `0002_identity.sql`, `0003_platform.sql`, `0004_admin_billing_integrations.sql`, `shared/db/migrate.ts`, `shared/db/client.ts`, `shared/db/tenant.ts`, `tests/db/rls.test.ts`
**Produces:** `withTenant<T>(ctx: {tenantId: string; userId: string; role: Role}, fn: (q: Queryable) => Promise<T>): Promise<T>`, `withPlatform<T>(ctx: {userId: string}, fn): Promise<T>`, `withAnonymous<T>(fn)` (only security-definer functions work there).
- [ ] Write `tests/db/rls.test.ts`. As tenant A, selecting from users, sessions, invitations, audit_log and credit_ledger returns only A's rows. Inserting a row with tenant B's id is rejected (`new row violates row-level security policy`). Updating B's row affects 0 rows. A tenant context can't read `integrations.*` or `admin.security_alerts` (0 rows). A platform context sees both tenants. An anonymous context sees 0 rows in every table. `proveandlaunch_app` has `rolbypassrls = false` and owns no table. Every table in the four schemas has RLS forced, checked through `pg_class.relforcerowsecurity`, so a new table without RLS fails the test.
- [ ] Run `npm test -- tests/db/rls.test.ts`. Expected: it fails (no schema yet).
- [ ] Write the migrations and `withTenant` / `withPlatform`, which do BEGIN, `set_config(…, true)`, run fn, then COMMIT, or ROLLBACK if fn throws.
- [ ] Run it again. Expected: it passes. Then commit.

### Task 2.2: Permissions
**Files:** `platform/identity/permissions.ts`, `platform/identity/errors.ts`, `platform/tests/identity/permissions.test.ts`
**Produces:** `type Role = 'super_admin'|'owner'|'cmo'|'sales'`, `type Actor = {userId: string; tenantId: string|null; role: Role}`, `can(actor, perm, target?: {tenantId?: string|null; userId?: string}) => boolean`, `assertCan(...) => void`, `canAssignRole(actor, target: {userId, tenantId, currentRole}, newRole, ownersLeft: number) => {ok: true} | {ok: false; reason: string}`
- [ ] Write the tests: the full matrix above (every role × every permission). Owner of A on target tenant B is false. Sales can't open `platform.console`. Owner can assign cmo/sales in own tenant but not owner. Super admin can assign owner. No one can change their own role. Demoting the last owner is refused with "A business needs at least one owner".
- [ ] Run (fails), implement, run (passes), commit.

### Task 2.3: Passwords and lockout
**Files:** `platform/identity/passwords.ts`, `shared/security/rate-limit.ts`, `platform/tests/identity/passwords.test.ts`
**Produces:** `hashPassword(pw) => Promise<string>` (`$argon2id$` prefix), `verifyPassword(hash, pw) => Promise<boolean>`, `validateNewPassword(pw, {breachCheck}) => Promise<string[]>` (error messages), `isLocked(email, ip) => Promise<{locked: boolean; until?: Date}>`
- [ ] Tests: the hash starts with `$argon2id$v=19$m=19456,t=2,p=1$`. The same password gives different hashes. A wrong password fails. Under 12 characters gives "Use at least 12 characters". A breached password gives "This password has appeared in a data breach. Choose another." The 6th attempt after 5 failures in 15 minutes is locked. After 15 minutes it's unlocked.
- [ ] Run, implement, run, commit.

### Task 2.4: Sessions and MFA
**Files:** `platform/identity/sessions.ts`, `platform/identity/mfa.ts`, `platform/identity/login.ts`, `shared/security/crypto.ts`, `platform/tests/identity/sessions.test.ts`, `platform/tests/identity/login.test.ts`
**Produces:** `createSession(user, meta) => {token, expiresAt}`, `getSession(token) => SessionUser | null`, `revokeSession(token)`, `revokeAllSessions(userId)`, `beginMfaEnrollment(userId) => {otpauthUrl}`, `confirmMfa(userId, code)`, `signIn({email, password, ip, ua}) => {status:'ok'|'mfa_required'|'mfa_setup_required'|'invalid'|'locked'|'suspended', …}`, `completeMfa(pendingToken, code)`
- [ ] Tests: only the token hash is stored. An expired or idle session (over 30 minutes) returns null. A revoked session returns null. `revokeAllSessions` ends every session. A super_admin without MFA gets `mfa_setup_required`. A wrong TOTP is refused and counts as a failure. A user of a suspended tenant gets `suspended`, and their existing session returns null. The same response is given for an unknown email and a wrong password (no user enumeration).
- [ ] Run, implement, run, commit.

### Task 2.5: Audit log and events
**Files:** `shared/security/audit.ts`, `shared/events/contracts.ts`, `shared/events/outbox.ts`, `tests/security/audit.test.ts`
**Produces:** `audit(q, entry: AuditEntry)`, `publish(q, event: ProveAndLaunchEvent)`. Both take the transaction's `q`, so they commit or roll back with the change.
- [ ] Tests: an audit row is written with actor, tenant, action, reason and ip. `proveandlaunch_app` can't UPDATE or DELETE audit rows (permission denied). If the change rolls back, the audit row and the event roll back too. Tenant A can't read B's audit rows.
- [ ] Run, implement, run, commit.

### Task 2.6: Request context and route guard
**Files:** `shared/security/request-context.ts`, `proxy.ts`, `app/(auth)/staff-sign-in/*`, `tests/security/guard.test.ts`
**Produces:** `requireActor(perm) => Actor` (reads the cookie, loads the session, asserts the permission, otherwise redirects or calls `forbidden()`). It is used at the top of every page and server action.
- [ ] Tests: a business owner calling a console server action gets ForbiddenError, and the attempt is recorded as a security signal (`failed_permission_check`). No cookie redirects to sign-in.
- [ ] Run, implement, run, commit.

## Step 3: Design system

### Task 3.1: Port the design CSS and build shared components
**Files:** `styles/proveandlaunch.css`, `app/layout.tsx` (fonts through `next/font`: Anton, Inter, JetBrains Mono), `components/ui/*.tsx`, `app/dev/components/page.tsx` (a gallery, dev only)
- [ ] Port `mf.css` + `sf.css` + the console (`.pc`) rules exactly. Build ConsoleShell, Button, Tag, Kpi/KpiRow, Panel, DataTable, EmptyState, ErrorState, LoadingState, PermissionDenied, ConfirmDialog (type-to-confirm + reason), Toast (with undo) and Field.
- [ ] Render the gallery at 1440px and 375px. There should be no horizontal page scroll, focus rings should be visible, and contrast should be AA. Then commit.

## Step 4: Phase 1, super admin (mock integration data)

The integrations module ships a `MockProviderAdapter` behind the same `ProviderPort` contract that real adapters will use. The seed loads the demo data from the design (`docs/screens/super-admin/source/*`).

Each task below means: a server loader in `platform/admin` (or `integrations` / `billing`) wrapped in `withPlatform`, a page in `app/console/...` using `requireActor('platform.console')`, all five states, and server actions that audit and publish. Tests cover the loader and the actions: permission denied for owner/cmo/sales, an audit row written, and the event published.

| Task | Screen(s) | Server actions |
|---|---|---|
| 4.1 | Sign in with MFA | sign in, MFA setup and verify, sign out, log out everywhere |
| 4.2 | Overview, Revenue & margin | none (read only) |
| 4.3 | Businesses, Business, Create a business | create, edit plan and seats, adjust credits, suspend, reactivate, delete (type-to-confirm, 30-day restore), restore |
| 4.4 | Products & partners, Plans & pricing, Credit balances | publish plan version, adjust credits |
| 4.5 | Integrations, Integration, Keys & webhooks | rotate key (shown masked), revoke, test connection (mock) |
| 4.6 | Provider routing, Change routing | change a business's route, "use default for everyone" |
| 4.7 | Customer data oversight, Support access | request access (needs the owner's consent), end access |
| 4.8 | Security alerts, Security alert | resolve, escalate. Alerts are raised by failed permission checks, unusual logins and mass exports. |
| 4.9 | System health, Incident | open, update and resolve an incident |
| 4.10 | Audit log, Audit event | filter, export CSV (audited) |
| 4.11 | Phase 1 audit | security, engineering and UX checklists from `master-build-agent.md`. Fix before Phase 2. |

## Step 5: Phase 2, business level (outline, detailed before it starts)

Owner sign-up and three-step setup, sign in with MFA, dashboard, team (invite, role, remove, reset access), person, sales summary, billing (Stripe), change plan, buy credits, settings (with branding), activity, and the owner's sales setup screens (outcomes, campaigns and knowledge, listening, signal, enrichment, email and deliverability, compliance, human review, reports, rep continuity). One owner menu across all of them.

## Step 6: Phase 3, sales (outline, detailed before it starts)

Sign in, overview, Autopilot, prospect lists, Sales Floor and dialer, lead, inbox, message, pipeline, conversations, call, meetings, meeting, sequences, sequence editor and profile. Outcome tags (interested, too expensive, not now, wrong fit) are on calls, messages and meetings, and publish `outcome.tagged`. There is an AI assistant behind `platform/ai` with tenant-scoped context and guards against prompt injection from imported lead data.

## Privacy: shared opt-out list and deletion on request

Integration Rulebook 2. `platform/privacy` (schema `privacy`, migration 0016).

- **One opt-out list for every business.** Someone who opts out with any business, on the public `/opt-out` page or through the console is never contacted by any business again. The list stores a fingerprint and a masked label, never the address. Reveals return nothing (and charge nothing) for an opted-out person, and the assistant won't draft or approve outreach to them.
- **Who adds to it:** a salesperson or owner on a lead ("They asked not to be contacted", which also closes the lead as lost), an owner's do-not-contact entry with "They asked not to be contacted" ticked (emails only; domains stay the business's own), the person on `/opt-out`, and the super admin. Only the super admin can take someone off, with a reason.
- **Deletion within 30 days.** Requests come from the public page, from an owner (Compliance & opt-outs), or are logged in the console (Opt-outs & deletion, `/console/privacy`). The super admin types the person's email to confirm; `sales.erase_people` then deletes their contact record, leads, activity, AI drafts, list entries and do-not-contact entries in every business, the person stays on the opt-out list, and the plain email is forgotten. Each affected business gets an audit entry without personal data.
- **Deadline alerts:** the scheduled job raises a `privacy_deadline` security alert 7 days before the deadline and a high one once it's late.
- **Not covered yet:** audit log labels written before a deletion can still name the person (kept as a legal record), contacts that were never revealed carry no email to match, and a platform user (staff or rep) asking for deletion is handled by removing their account.

## Alerts outside the console

Integration Rulebook go-live item "Monitoring and alerts live". `platform/admin/notify.ts` (migration 0017 adds `notified_at` to `admin.security_alerts` and `admin.incidents`).

- The scheduled job (`/api/jobs/run`) calls `deliverAlerts()` after its other work. It sends each new security alert of medium severity or higher, and each new incident, once. Anything that fails stays waiting and is retried on the next run. Nothing older than 24 hours is sent, and migration 0017 marks everything already in the console as seen.
- Channels come from Worker secrets: `ALERT_SLACK_WEBHOOK_URL` (only `https://hooks.slack.com/…` is accepted) and `ALERT_EMAIL_TO` (comma list, up to 10). Email stays off until a mail transport is registered, so Slack isn't sent the same alert every run.
- Messages hold the summary, severity, business name and a console link. They never include the alert's detail (names, emails, network addresses).
- System health shows which channels are on.

## Hosting on Cloudflare

- **Build:** `npm run cf:build` runs `next build`, then OpenNext writes `.open-next/worker.js`. `wrangler.jsonc` points at `worker.ts`, which wraps it. `npm run cf:preview` runs it locally in workerd; `npm run cf:deploy` deploys.
- **worker.ts** does three things: hands the precompiled Argon2id WebAssembly to `platform/identity/passwords.ts` (Workers can't compile WebAssembly at run time), sets `DATABASE_URL` from the Hyperdrive binding, and turns on one connection per transaction. A Postgres connection belongs to the request that opened it on Workers, so there `acquire()` in `shared/db/client.ts` opens a fresh connection for each transaction and closes it at the end (Hyperdrive pools in front of Postgres); on Node it uses one shared pool.
- **Database:** Supabase Postgres. The app connects as `proveandlaunch_app` (not the Supabase `postgres` role, which bypasses RLS) through a Hyperdrive config: `npx wrangler hyperdrive create proveandlaunch-db --connection-string=…`, then put its id in `wrangler.jsonc`. Migrations run from a machine or CI with `MIGRATION_DATABASE_URL`, never from the Worker.
- **Secrets:** `npx wrangler secret put` for `CONTEXT_SIGNING_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` (and `DATABASE_URL` if Hyperdrive isn't used). Plain settings go in `vars`.
- **Stripe webhook:** verified with `constructEventAsync` (Web Crypto), which works on both runtimes. Point the Stripe endpoint at `https://<domain>/api/stripe/webhook`.
- **Known limits:** `proxy.ts` runs as Node.js middleware, which OpenNext marks experimental on Cloudflare. It works in local workerd tests; recheck on each OpenNext upgrade. Background jobs will use Cloudflare Queues or Cron Triggers when the job queue lands.

## Email sequences (Saleshandy adapter)

Integration Rulebook 3 (email). `platform/integrations` (outreach contract, `adapters/saleshandy.ts`, `outreach.ts`, `outreach-poll.ts`), `products/launch/sales/sequences.ts`, migration 0022.

- **Accounts.** Each owner connects the business's own key in Company settings → Connections. It is checked with the service, stored encrypted for that business, and never sent back to the browser. The super admin can lend the platform account to a business (console → business → Usage), optionally limited to one client. The business's own account always comes first.
- **From the sales app.** A rep puts their lead, or up to 25 people from a list, into a sequence, and pauses, resumes or removes them. Before starting, they see the mailboxes, daily limit, emails left today and whether the sequence has an unsubscribe link, and confirm the sending rules. The server refuses a sequence with no unsubscribe link, a paused sequence, and any address that is opted out, suppressed, or has bounced or unsubscribed before.
- **Activity back.** A secret webhook URL and token header per business (Saleshandy doesn't sign webhooks) bring in sent, opened, clicked, replied, bounced, unsubscribed, outcome changed and finished. If the webhook isn't delivering, activity is polled every 15 minutes instead. Both paths publish once-only internal events (`email.*`, `prospect.unsubscribed`, `sequence.*`).
- **Events into sales.** `shared/events/consume.ts` delivers outbox events to registered consumers, each with its own cursor, inside the business's own transaction, with a receipt so redelivery changes nothing. `sales.sequence-events` writes the timeline entry, moves new leads to contacted, and adds bounces and unsubscribes to the suppression list (unsubscribes also go on the shared opt-out list and close the lead).

## Personal mailboxes (Gmail, Outlook, other providers)

Integration Rulebook 3 (email). `platform/integrations` (mailbox contract `ports/mailbox.ts`, `adapters/gmail.ts`, `adapters/outlook-mail.ts`, `adapters/imap-smtp.ts` with `smtp.ts`, `imap.ts`, `mail-socket.ts` and `mime.ts`, `mailbox.ts`), `products/launch/sales/email.ts`, migration 0051. Platform email (Resend) is separate and is never used for outreach.

- **One mailbox per person.** The owner connects theirs in Sales setup → Email & deliverability; reps connect theirs in Your settings. Gmail and Outlook use sign-in on Google's or Microsoft's page (reusing the calendar apps' client ids and vaulted secrets, with extra scopes). Yahoo, iCloud, Zoho, AOL, Fastmail, GMX and "Other" use an app password, checked against the mail server before it is saved and stored encrypted for that person only (`integrations.user_connections`). Connecting one disconnects the other.
- **Scopes.** Gmail asks only for `gmail.send` (sensitive: free Google review). Reading Gmail replies (`gmail.readonly`, restricted) is built but off behind `GMAIL_READ_REPLIES=on` until Google's CASA assessment passes. Outlook asks for `Mail.Send` and `Mail.Read`. IMAP/SMTP reads the inbox headers and the first 2 KB of each new message.
- **Sending rules (server side).** Never to the shared opt-out list, the business's do-not-contact list (address or domain), or an address that bounced or unsubscribed; only verified emails while "hold unverified" is on; the owner's compliance footer is required and added to every email; the owner's daily limit per person (25/50/100/200, default 50) and a platform hard cap of 500. Each send is one attempt (no retry, so no duplicates), audited, and on the lead's timeline.
- **Security.** Mail servers must be public host names (no IPs, no internal suffixes), checked on save and on every use; TLS 1.2+ with certificate checks; STARTTLS is required on 587; header values are stripped of line breaks. Passwords never come back to the browser and are never logged. Recipients are stored only as a fingerprint.
- **Replies.** The scheduled job (`/api/jobs/run`) reads replies every 15 minutes per person, for threads from the last 30 days. Each reply is recorded once and published as `email.replied` (source `mailbox`). A reply from the original recipient that clearly asks to stop goes on the opt-out list and publishes `prospect.unsubscribed`. Message records are deleted after 180 days and on erasure requests.
- **Owner view.** Team mailboxes: who is connected, whether it works and how many sent today. No addresses of leads, no secrets.
