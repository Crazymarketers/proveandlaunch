# Operations: monitoring, backups and limits

What keeps the live site observable and recoverable, and what to set up once. Hosting is Cloudflare Workers
(OpenNext) with Supabase Postgres behind Hyperdrive. Secrets never go in the repo.

## Health check

`GET /api/health` (public, no internals): `200 {"status":"ok","database":"ok"}` when the Worker can reach Postgres,
`503 {"status":"down"}` when it can't (3-second limit). `HEAD` works too.

## Uptime checks

`.github/workflows/uptime.yml` runs every 5 minutes. For each URL in `SITES` it checks `/api/health` and that the
sign-in page answers 200 with the security headers in place, retrying once after 30 seconds. Slack hears when a
site goes down and when it recovers (not every run); GitHub emails failed runs.

Limits: GitHub can start scheduled runs late, and pauses them after 60 days without a commit. For a second line,
point a free external monitor (UptimeRobot or Better Stack) at `https://<site>/api/health`.

## Error monitoring (Sentry)

Every uncaught server error (pages, server actions, route handlers) goes to Sentry from `instrumentation.ts`, and
anything that escapes Next.js or a failed cron run goes from `worker.ts`. The event carries the same reference the
error screen shows the user (tag `digest`; the screen shows it as `BZ-…` and similar), so a customer's reference
finds the exact error. No cookies, headers, query strings, bodies, emails, IP addresses or keys are sent; ids and
invite/reset tokens are blanked in paths. At most 20 events a minute per Worker isolate.

Setup: create a Sentry project (platform: JavaScript), copy its DSN, then
`npx wrangler secret put SENTRY_DSN`. Optional `SENTRY_RELEASE`. Without the secret, reporting is off.

## Alerts to the super admin

New incidents and medium-or-higher security alerts go to Slack (and email once a mail transport exists) from the
scheduled job, once each (`modules/admin/notify.ts`). Needs the Worker secret `ALERT_SLACK_WEBHOOK_URL`.

A provider circuit breaker tripping (repeated failures, or a rejected key) opens an incident such as
"Apollo is failing" every time it trips, one open incident per failure, so the admin hears about it within one
cron run (5 minutes). Add the same webhook as the GitHub secret `ALERT_SLACK_WEBHOOK_URL` for backup and uptime alerts.

## Daily backups with a tested restore

`.github/workflows/backup.yml`, daily at 07:17 UTC and on demand:

1. `scripts/backup/backup.ts` dumps the app's schemas (not Supabase's own) and writes a manifest from the same
   snapshot: migrations, and every table's row count and RLS flags.
2. The dump is encrypted on the runner with `BACKUP_PASSPHRASE` (AES-256) and uploaded to a private R2 bucket.
   Backups older than 35 days are deleted.
3. A second job downloads that same file back, decrypts it, restores it into a throwaway Postgres and checks it
   against the manifest (`scripts/backup/verify-restore.ts`): same migrations, same rows in every table, RLS still
   enabled and forced, and the app role sees no business rows without a signed context.

The backup includes `app.context_key`, so a restore keeps working sessions. Treat the passphrase like a key.

### One-time setup

1. Cloudflare → R2 → create a private bucket (for example `proveandlaunch-backups`). R2's free tier covers this.
2. R2 → Manage API tokens → create a token with **Object Read & Write** on that bucket only. Note the access key id,
   secret and your account id.
3. Supabase → Connect → Session pooler connection string for the `postgres` user (it can switch to
   `proveandlaunch_owner`, which reads every row), or a `proveandlaunch_owner` login once it has a password.
4. Generate a long passphrase (for example `openssl rand -base64 48`) and keep a copy in your password manager.
   Without it the backups can't be opened.
5. GitHub → repository → Settings → Secrets and variables → Actions: add `BACKUP_DATABASE_URL`,
   `BACKUP_PASSPHRASE`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET`, and optionally
   `ALERT_SLACK_WEBHOOK_URL`.
6. Actions → Backup → Run workflow. Both jobs should pass.

Until the secrets exist the workflow passes with a warning that backups aren't set up.

### Before every migration

Run Actions → Backup → Run workflow and wait for the restore check to pass, then migrate.

### Restoring for real

1. Download the file you want from the R2 bucket (`daily/<date>.tar.gpg`).
2. `gpg --decrypt --output backup.tar <file>` (asks for the passphrase), then `tar -xf backup.tar`.
3. Restore into a new database first and check it:
   `RESTORE_SUPERUSER_URL=postgres://postgres@localhost:5432/postgres npx tsx scripts/backup/verify-restore.ts <dir>`.
4. To replace live data, restore `db.dump` with `pg_restore --single-transaction` into a fresh Supabase project
   (create the two roles and the `extensions` schema first, as in `shared/db/bootstrap.ts`), then point the
   Hyperdrive config at it. Do this with the person who owns the data; it can't be undone.

## Rate limits

Two layers:

- **At the edge** (`shared/security/edge-limit.ts`, run in `worker.ts` before Next.js): per client address,
  600 requests a minute overall and 20 form posts a minute to sign-in, sign-up, staff sign-in, setup, reset,
  invitations and opt-out. Answers `429` with `Retry-After: 60`. Uses the Workers Rate Limiting bindings in
  `wrangler.jsonc` (`RL_GENERAL`, `RL_AUTH`); repeat them in any `env` block. Stripe's webhook and the scheduler
  are exempt. If a binding fails, the request goes through.
- **In the database** (exact, shared across locations): sign-in lockout per email and per address, sign-up, code
  attempts and resends, password reset, first-admin setup, opt-out, and the AI assistant.

## Security headers

Pages and API responses: `proxy.ts` sets a nonce-based CSP, HSTS (2 years, preload), `X-Content-Type-Options`,
`X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy` and `Cross-Origin-Opener-Policy`.
Static files: `public/_headers` adds `nosniff`, HSTS, referrer policy and frame denial, and a year's caching for
hashed build files. The uptime check fails if the main headers go missing.
