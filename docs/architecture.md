# Architecture

ProveAndLaunch is a multi-tenant sales platform: one Next.js app (a modular monolith) on Cloudflare Workers, one
Postgres database (Supabase) with row-level security, and separate research engine services. This page explains how
the parts fit. The rules that block a merge are in `CLAUDE.md`; the full standards are in `docs/master-build-agent.md`.

## Request path

```
browser ──► proxy.ts ──► app/ (page or server action) ──► products/<p>/<name> or platform/<name> ──► shared/db (withTenant / withPlatform)
            (cookie gate,     (requireActor: session     (assertCan, one       (signed context, RLS in Postgres)
             CSP nonce)        + permission)              transaction, audit)
```

1. **`proxy.ts`** is a cheap first gate: no session cookie means a redirect to the right sign-in page. It also sets a
   Content-Security-Policy with a fresh nonce per request. It never decides access.
2. **Pages and server actions** (`app/`) call `requireActor(permission)` (`shared/security/request-context.ts`),
   which resolves the session and checks the permission on the server. Pages render all five states: empty,
   loading, error, success and permission denied.
3. **Modules** (`products/<product>/<module>` and `platform/<module>`) hold all business logic and SQL. Every command checks `assertCan()` again, opens one
   transaction, writes its audit entry in that transaction and publishes its events to the outbox.
4. **The database** enforces tenant isolation. The app connects as `proveandlaunch_app` (not a superuser, owns no
   tables, cannot bypass RLS). Each transaction carries an HMAC-signed context (`shared/db/tenant.ts`) that Postgres
   verifies in `app.ctx()`; every tenant table's policies read it.

## Layout of the repository

| Path | What lives there |
| --- | --- |
| `app/` | Next.js routes: `/console` (super admin), `/app` (business owner), `/sales`, `/marketing`, sign-in flows under `(auth)`, and `api/` (webhooks, OAuth callbacks, the job runner). See `app/README.md`. |
| `components/` | Shared React components in the existing design system. See `components/README.md`. |
| `products/` | One folder per product (Prove, Launch, Run, Messaging, Voice), each holding its modules and tests, so an expert can own one product. See `products/README.md` and decision 0008. |
| `platform/` | Modules every product shares (identity, business, billing, payments, admin, integrations, privacy, ops, ai). Never imports a product. See `platform/README.md`. |
| `shared/` | Cross-cutting infrastructure: database access, events, security, mail, formatting. See `shared/README.md`. |
| `shared/db/migrations/` | Numbered SQL migrations, applied in order by the owner role. |
| `engines/` | Research engine services (Python), each wrapping a pinned upstream project. See `engines/README.md`. |
| `services/` | Other services outside the Worker: the agents planner (`agents-orchestrator`) and the personal assistant tools (`assistant`). |
| `tests/` | Vitest suites (RLS, permissions, module behaviour, architecture guards). See `tests/README.md`. |
| `docs/` | Plans, design hand-off, screen notes, audits and this page. |
| `worker.ts`, `wrangler.jsonc`, `open-next.config.ts` | Cloudflare Workers entry and config (OpenNext). |

## Roles

| Role | Where they work | Notes |
| --- | --- | --- |
| Super admin (platform staff) | `/console` | Only role that sees provider names and keys (masked). MFA required. |
| Owner | `/app`, plus `/sales` and `/marketing` | Assigns Marketing lead, Marketing member and Sales. MFA required. |
| Marketing lead / member | `/marketing` | Members submit work; leads approve. Nobody approves their own work. |
| Sales | `/sales` | Works their own leads. Never sees research data, provider names or billing. |
| Research, co-admins, sales manager, front desk, specialist | `/app`, `/sales`, `/marketing` as permitted | See `docs/decisions/0001-extended-roles.md`. |

Permissions per role are defined once in `platform/identity/permissions.ts`.

## How modules talk

- **Exported functions** that take the caller's `Queryable` (same transaction, same RLS context).
- **Events** through the transactional outbox (`shared/events/outbox.ts`): written in the caller's transaction, then
  delivered by `dispatchEvents()` (`shared/events/consume.ts`) to consumers registered by name. Each consumer runs inside
  the event's own business, records a receipt so a repeat changes nothing, and failures are parked after 5 attempts.
- A module never runs SQL on another module's schema (`tests/architecture/module-boundaries.test.ts`).

The main loop, all through events:

```
research (experiment completed, buyer profile approved)
   └─► marketing approval ─► sales (draft list, playbook) ─► calls, emails, meetings, outcome tags, deals
                                                                 └─► learning (prediction vs reality, accuracy)
                                                                         └─► research (personas grounded in real language)
```

## The AI layer

Every model call, whichever product makes it: the sales assistant and Autopilot (`platform/ai`), the research model
calls and engines (`products/prove/research`, `engines/`), and the agents (`products/run/agents`, `services/agents-orchestrator`).
Its rules are in `docs/products/ai-layer/GUIDELINES.md`; the full map of who calls whom, which events carry AI work
between products, the gaps and the plan to bring it under one gateway, guard, autonomy scale and approvals inbox are in
`docs/ai-layer-map.md`.

## Integrations

Every outside provider sits behind one contract per capability in `platform/integrations/ports/` (data, outreach,
calling, calendar), plus platform email. Calls are routed in the order the super admin chose, run as jobs with
timeouts, retries, rate limits and a circuit breaker, fall back to stored data where the provider's terms allow it,
and then to a demo adapter. Keys stay in the encrypted vault on the server. See `platform/integrations/README.md` and
`docs/integration-rulebook.md` (go-live checklist).

## Security model (summary)

- OWASP ASVS Level 2 is the standard (`docs/master-build-agent.md`, audits in `docs/security-audit.md` and
  `docs/security-review-2026-12-04.md`).
- Tenant isolation in Postgres (RLS + signed context), checked by `tests/db/`.
- Server-side permission checks only; the UI hiding something is never the control.
- Argon2id passwords (WASM), TOTP MFA for super admin and owners, hashed session tokens with absolute and idle
  timeouts, database-backed sign-in lockout.
- AES-256-GCM encryption with a separate key per purpose and per-business derived keys for recordings, transcripts,
  texts and ad images (`shared/security/crypto.ts`).
- Webhooks verified (HMAC with replay window, Ed25519, or constant-time token) and size-capped before parsing.
- Every sensitive action is audited in the same transaction (`shared/security/audit.ts`).
- The AI assistant only sees the current business's data, fences imported text against prompt injection and never
  sends anything without the rep's approval (`platform/ai/README.md`).

## Configuration

Twelve-Factor: all configuration comes from environment variables, listed in `.env.example` (names only, never values).
Secrets are set with `wrangler secret put` in production. Integrations are switched on per provider with a `*_ADAPTER=live`
flag and, during roll-out, limited to listed businesses with `*_TENANTS`.

## Background work

`app/api/jobs/run/route.ts` is called every few minutes by the Worker's Cron Trigger (`worker.ts`) with
`Authorization: Bearer $JOBS_SECRET`. It runs live provider key checks and credit sync, due job retries, cache retention,
saved signal searches, calendar sync, privacy deadline alerts, alert notifications to Slack/email, event delivery to
consumers, call summaries, Autopilot, research, media and smart-brief jobs, agent planning and agent jobs, and
retention purges. A failed step goes on the ops problem list (`platform/ops`) for the automatic fixer. The file's header
comment has the full, current list; `docs/ai-layer-map.md` section 2.4 has the order.
