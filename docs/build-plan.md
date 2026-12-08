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
- MFA (TOTP, 30s step, 6 digits) is required for `super_admin` and `owner`, and optional for `cmo` and `sales`. TOTP secrets are encrypted with AES-256-GCM using `MFA_ENCRYPTION_KEY`.
- Login lockout: 5 failed attempts for one email within 15 minutes locks that email for 15 minutes. There is also a limit of 20 attempts per IP per 15 minutes. Passwords must be at least 12 characters and pass a breached-password check (HIBP k-anonymity, which can be switched off in tests).
- Roles are `super_admin | owner | cmo | sales`. A `super_admin` has `tenant_id = null`, and every other role has a tenant.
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
| `admin.security_alerts` | id, tenant_id (nullable), kind, severity, summary, status, created_at, resolved_at, resolved_by | platform only |
| `admin.incidents` | id, title, severity, status, started_at, resolved_at | platform only |
| `admin.incident_updates` | id, incident_id, body, author_id, at | platform only |
| `admin.support_access` | id, tenant_id, requested_by, reason, scope, status (`pending` / `granted` / `ended`), consent_by, expires_at | platform: all · tenant: own (the owner grants consent) |
| `billing.credit_ledger` | id, tenant_id, delta, reason, actor_user_id, created_at | platform: all · tenant: own (read) |
| `integrations.providers` | id, key, display_name, category, status, last_sync_at, last_error | platform only |
| `integrations.provider_keys` | id, provider_id, last4, vault_ref, created_at, rotate_by, revoked_at | platform only. No plaintext column exists. |
| `integrations.routing` | id, tenant_id, signals, contacts, verification, voice, ai (provider ids) | platform only (businesses never see provider names) |
| `integrations.provider_calls` | id, tenant_id, user_id, provider_id, operation, cost_cents, result, at | platform only |

Security-definer functions (owned by the migration role, `search_path` pinned, returning the minimum columns):

- `identity.login_lookup(email)` returns id, tenant_id, role, password_hash, mfa_enabled, status, locked_until, failed_attempts, tenant_status.
- `identity.session_lookup(token_hash)` returns session plus user plus tenant status.
- `identity.record_login_attempt(email, ip, success)` and `identity.recent_failures(email, ip, since)`.

## Events

Foundation and Phase 1: `business.created`, `business.updated`, `business.suspended`, `business.reactivated`, `business.deleted`, `business.restored`, `user.invited`, `user.joined`, `user.role_changed`, `user.removed`, `user.access_reset`, `session.revoked_all`, `mfa.enabled`, `plan.published`, `plan.changed`, `credits.adjusted`, `integration.status_changed`, `integration.key_rotated`, `routing.changed`, `security.alert_raised`, `security.alert_resolved`, `incident.opened`, `incident.updated`, `incident.resolved`, `support_access.requested`, `support_access.granted`, `support_access.ended`.

Phase 3: `prospect_list.created`, `lead.created`, `call.logged`, `email.replied`, `meeting.booked`, `outcome.tagged`, `deal.won`, `deal.lost`.

Later (research and ads): `idea.tested`, `ad.copy.drafted`, `ad.approved`, `ad.results.synced`.

Every event has `{ type, tenantId | null, actorUserId | null, occurredAt, payload }` and is typed in `shared/events/contracts.ts`.

## Permissions

`modules/identity/permissions.ts` exports `can(actor, permission, target?)` and `assertCan(...)`, which throws `ForbiddenError`.

| Permission | super_admin | owner | cmo | sales |
|---|---|---|---|---|
| `platform.console` / `business.manage_all` / `integrations.manage` / `plans.manage` / `audit.read_all` | ✓ | | | |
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
**Files:** `modules/identity/permissions.ts`, `modules/identity/errors.ts`, `tests/identity/permissions.test.ts`
**Produces:** `type Role = 'super_admin'|'owner'|'cmo'|'sales'`, `type Actor = {userId: string; tenantId: string|null; role: Role}`, `can(actor, perm, target?: {tenantId?: string|null; userId?: string}) => boolean`, `assertCan(...) => void`, `canAssignRole(actor, target: {userId, tenantId, currentRole}, newRole, ownersLeft: number) => {ok: true} | {ok: false; reason: string}`
- [ ] Write the tests: the full matrix above (every role × every permission). Owner of A on target tenant B is false. Sales can't open `platform.console`. Owner can assign cmo/sales in own tenant but not owner. Super admin can assign owner. No one can change their own role. Demoting the last owner is refused with "A business needs at least one owner".
- [ ] Run (fails), implement, run (passes), commit.

### Task 2.3: Passwords and lockout
**Files:** `modules/identity/passwords.ts`, `shared/security/rate-limit.ts`, `tests/identity/passwords.test.ts`
**Produces:** `hashPassword(pw) => Promise<string>` (`$argon2id$` prefix), `verifyPassword(hash, pw) => Promise<boolean>`, `validateNewPassword(pw, {breachCheck}) => Promise<string[]>` (error messages), `isLocked(email, ip) => Promise<{locked: boolean; until?: Date}>`
- [ ] Tests: the hash starts with `$argon2id$v=19$m=19456,t=2,p=1$`. The same password gives different hashes. A wrong password fails. Under 12 characters gives "Use at least 12 characters". A breached password gives "This password has appeared in a data breach. Choose another." The 6th attempt after 5 failures in 15 minutes is locked. After 15 minutes it's unlocked.
- [ ] Run, implement, run, commit.

### Task 2.4: Sessions and MFA
**Files:** `modules/identity/sessions.ts`, `modules/identity/mfa.ts`, `modules/identity/login.ts`, `shared/security/crypto.ts`, `tests/identity/sessions.test.ts`, `tests/identity/login.test.ts`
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

Each task below means: a server loader in `modules/admin` (or `integrations` / `billing`) wrapped in `withPlatform`, a page in `app/console/...` using `requireActor('platform.console')`, all five states, and server actions that audit and publish. Tests cover the loader and the actions: permission denied for owner/cmo/sales, an audit row written, and the event published.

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

Sign in, overview, Autopilot, prospect lists, Sales Floor and dialer, lead, inbox, message, pipeline, conversations, call, meetings, meeting, sequences, sequence editor and profile. Outcome tags (interested, too expensive, not now, wrong fit) are on calls, messages and meetings, and publish `outcome.tagged`. There is an AI assistant behind `modules/ai` with tenant-scoped context and guards against prompt injection from imported lead data.

## Hosting on Cloudflare

- **Build:** `npm run cf:build` runs `next build`, then OpenNext writes `.open-next/worker.js`. `wrangler.jsonc` points at `worker.ts`, which wraps it. `npm run cf:preview` runs it locally in workerd; `npm run cf:deploy:staging` deploys the staging Worker (`proveandlaunch-staging`, its own Supabase project and Hyperdrive config); `npm run cf:deploy:production` deploys production and needs the owner's yes. Roll back either with `npx wrangler rollback [--env staging]`.
- **worker.ts** does three things: hands the precompiled Argon2id WebAssembly to `modules/identity/passwords.ts` (Workers can't compile WebAssembly at run time), sets `DATABASE_URL` from the Hyperdrive binding, and runs each request in its own database scope. A Postgres connection can't be shared between requests on Workers, so `getPool()` returns a small per-request pool there and one shared pool on Node.
- **Database:** Supabase Postgres. The app connects as `proveandlaunch_app` (not the Supabase `postgres` role, which bypasses RLS) through a Hyperdrive config: `npx wrangler hyperdrive create proveandlaunch-db --connection-string=…`, then put its id in `wrangler.jsonc`. Migrations run from a machine or CI with `MIGRATION_DATABASE_URL`, never from the Worker.
- **Secrets:** `npx wrangler secret put` for `CONTEXT_SIGNING_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` (and `DATABASE_URL` if Hyperdrive isn't used). Plain settings go in `vars`.
- **Stripe webhook:** verified with `constructEventAsync` (Web Crypto), which works on both runtimes. Point the Stripe endpoint at `https://<domain>/api/stripe/webhook`.
- **Known limits:** `proxy.ts` runs as Node.js middleware, which OpenNext marks experimental on Cloudflare. It works in local workerd tests; recheck on each OpenNext upgrade. Background jobs will use Cloudflare Queues or Cron Triggers when the job queue lands.
