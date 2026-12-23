# Production Readiness Audit: ProveAndLaunch live site (main @ 72754fd)

**Perspective**: Production Readiness Engineer
**Date**: 2026-12-03
**Plan**: the running system on `main` (Cloudflare Worker `proveandlaunch` via OpenNext, Supabase Postgres free plan behind Hyperdrive, Cron Trigger every 5 minutes), plus the requested additions: error monitoring, uptime checks, daily backups with a tested restore, security headers, rate limiting, and an admin alert when a provider circuit breaker trips.

## Plan Summary
The app itself is well defended (RLS, server-side permission checks, nonce CSP, per-action rate limits, bounded provider retries with a breaker). What is missing is everything that tells us when production is broken and lets us recover: nothing reports server errors, nothing checks the site is up, `/api/health` is listed as public but does not exist, and the free Supabase plan keeps no restorable backups, so one bad migration or a mistaken delete loses customer data for good.

## Files Reviewed
| File | Production Role | Risk |
|------|----------------|------|
| `worker.ts` | Worker entry, per-request DB scope, cron → `/api/jobs/run` | Medium: unhandled throws only reach Cloudflare logs |
| `proxy.ts` | Session redirect + security headers | Low: headers already strong |
| `wrangler.jsonc` | Bindings, vars, cron | Medium: no rate-limit binding; observability on but no alerting |
| `app/api/jobs/run/route.ts` | Scheduled work, alert delivery | Low |
| `platform/integrations/runtime.ts` | Provider jobs, retries, rate limit, circuit breaker | Medium: incident only opens on a *status change* |
| `platform/admin/alerts.ts`, `platform/admin/notify.ts` | Incidents and Slack/email delivery | Low: needs `ALERT_SLACK_WEBHOOK_URL` set |
| `shared/security/rate-limit.ts`, `platform/identity/*` | Sign-in lockout and per-action limits | Low per action; no global per-address cap |
| `app/*/error.tsx` | Error boundaries with a reference code | Medium: the reference (`digest`) goes nowhere we can look it up |
| `shared/db/*`, `shared/db/migrations/*` | Schema, roles, migrations (applied by hand in the SQL editor) | High: no backup before or after a migration |
| `.github/workflows/ci.yml` | Lint, typecheck, tests | Medium: Workers Builds deploys `main` without waiting for CI (staging thread owns this) |

## Verdict: APPROVE WITH CHANGES
Safe for the pilot's fictional/demo data. Not ready for real customer data until C1–C3 below are done.

## Critical Issues (Must Fix)
| # | Issue | File(s) | Production Failure Mode | Fix |
|---|-------|---------|------------------------|-----|
| C1 | No restorable backups (Supabase free plan has none) | infrastructure | A bad migration, a bug that deletes rows, or a lost project means permanent data loss | Daily encrypted `pg_dump` of the app schemas to Cloudflare R2 from GitHub Actions, then restore that exact file into a throwaway Postgres and verify row counts, migrations and RLS every day (`.github/workflows/backup.yml`, `scripts/backup/*`) |
| C2 | Server errors are invisible | `worker.ts`, no `instrumentation.ts` | A page throws for every owner; we hear about it from a customer, and the "reference" on the error screen can't be traced | Report every server error to Sentry with the same digest shown to the user, personal data scrubbed (`instrumentation.ts`, `shared/observability/sentry.ts`, worker-level catch) |
| C3 | No health endpoint or uptime check | `proxy.ts` lists `/api/health`, route missing | The Worker, Hyperdrive or Supabase (free projects pause after a week idle) goes down and nobody knows | `GET /api/health` checks the database with a short timeout and returns 200/503 with no internals; a scheduled check alerts on failure |

## Recommendations
| # | Issue | Why | Fix |
|---|-------|-----|-----|
| R1 | Breaker incident only opens when the provider's status changes | If the admin resolves the incident while the provider is still `down`, a later trip raises nothing | Open the incident whenever the breaker goes to `open` (the existing de-dupe keeps it to one open incident) |
| R2 | Breaker alerts depend on `ALERT_SLACK_WEBHOOK_URL`, which may not be set | Without it the alert only shows in the console | Confirm the secret is set; the health page already shows the channel state |
| R3 | No global per-address request cap | Per-action limits exist, but a flood of page loads or server-action posts still reaches Next.js and the database | Workers Rate Limiting binding checked in `worker.ts` before Next.js runs: a general cap per address and a tighter one for sign-in/sign-up/reset/opt-out posts |
| R4 | Deploys on push to `main` are not gated by CI | A red build still ships | Owned by the staging/CI thread |
| R5 | Migrations are applied by hand with no backup step | Manual SQL on live data with no undo | Run the backup workflow (manual trigger) before every migration; documented in `docs/operations.md` |
| R6 | The repository is public | Workflow logs and artifacts are visible to anyone | Backups never use artifacts or print data; the dump is encrypted before it leaves the runner |

## Nice-to-Haves
| # | Suggestion | Rationale |
|---|------------|-----------|
| N1 | Browser-side error reporting | Needs the Sentry host in `connect-src`; server errors are the bigger gap |
| N2 | An external uptime service (UptimeRobot/Better Stack free) as well as the GitHub check | GitHub can delay scheduled runs by 10+ minutes and pauses them after 60 days without commits |
| N3 | Point-in-time recovery (Supabase Pro) at real scale | Daily dumps lose up to 24 hours |

## Failure Mode Analysis
| Scenario | What Fails | User Impact | Recovery | Plan Handles It? |
|----------|-----------|-------------|----------|-------------------|
| Supabase pauses or is down | Every DB query | All screens show the error state | Health check goes 503 → alert; unpause in Supabase | Yes, after C3 |
| Bad migration or bulk delete | Data | Lost or wrong data | Restore yesterday's verified dump | Yes, after C1 |
| A page throws in production | That page | Error screen with reference | Sentry issue with the same reference, stack and route | Yes, after C2 |
| Apollo times out repeatedly | Prospect search | Stored data served, calls paused 60 s | Breaker → incident → Slack within one cron run (≤5 min) | Yes (R1 hardens re-trips) |
| Apollo rejects the key | Prospect search | Stored data | Breaker opens at once, incident "rejected our key" → Slack | Yes |
| Bot floods sign-in or sign-up | Auth endpoints, Argon2 cost | Slow sign-in for everyone | Edge cap per address before Next.js + existing lockouts | Yes, after R3 |
| Cron stops firing | Retries, retention, alert delivery | Alerts stop | Uptime check doesn't cover it; visible on the console health page | Partly |
| Backup job breaks | Backups | None until needed | Failed scheduled run emails the repo owner; Slack if configured | Yes |
| Sentry or Slack down | Reporting only | None | Reporting has a short timeout and never blocks the response | Yes |

## Environment Checklist
| Concern | Dev | Prod | Gap? |
|---------|-----|------|------|
| File paths | Local FS | Workers, no FS | No: nothing writes files |
| Network | localhost Postgres | Hyperdrive → Supabase pooler | No; health check covers it |
| Permissions | `proveandlaunch_app`, RLS | Same | No |
| Config | `.env.local` | Worker vars/secrets | New optional secrets: `SENTRY_DSN`; GitHub secrets for backups |
| Build output | `next dev` | `opennextjs-cloudflare build` | `instrumentation.ts` must run on workerd: no Node-only SDK, plain `fetch` |

## Verdict Details
- E2E Flow: PASS
- Error Recovery: CONCERNS (no backups) → fixed by C1
- Data Integrity: CONCERNS (manual migrations without a backup) → C1, R5
- Environment Parity: PASS
- Observability: CONCERNS (no error reporting, no uptime) → C2, C3

## Resolution (same branch)
| # | Status | Where | How it was confirmed |
|---|--------|-------|----------------------|
| C1 | Built; needs the R2 bucket and GitHub secrets | `.github/workflows/backup.yml`, `scripts/backup/*` | `platform/tests/ops/backup.test.ts` dumps the test DB, restores into a scratch DB and checks rows, migrations and RLS, and proves a tampered manifest fails. Also run by hand into a separate empty Postgres server with a Supabase-style layout (extensions in `extensions`, grants to `anon`), and the gpg encrypt/decrypt round trip (wrong passphrase refused). |
| C2 | Built; needs `SENTRY_DSN` | `instrumentation.ts`, `shared/observability/sentry.ts`, `worker.ts` | `tests/observability/sentry.test.ts` (envelope, scrubbing, cap, never throws). On a local Worker (`wrangler dev`, workerd), a failing page called `onRequestError` with its digest. |
| C3 | Built | `app/api/health/route.ts`, `.github/workflows/uptime.yml` | `tests/observability/health.test.ts`; on the local Worker: 200 with the database up, 503 with it down. |
| R1 | Fixed | `platform/integrations/runtime.ts`, `platform/admin/alerts.ts` | New tests: a trip reaches Slack once; a re-trip after the admin resolved the incident opens a new one. The incident de-dupe also now requires `resolved_at is null`. |
| R2 | Needs the person to confirm the Worker secret | — | — |
| R3 | Built | `shared/security/edge-limit.ts`, `wrangler.jsonc` | `tests/security/edge-limit.test.ts`; on the local Worker the 21st sign-in post in a minute got `429 Retry-After: 60` while another address still got 200. |
| Headers | Already complete on pages (checked on the live site); added for static files | `public/_headers` | Local Worker serves build files with `nosniff`, HSTS and `immutable` caching. |
| R5 | Documented | `docs/operations.md` | — |
