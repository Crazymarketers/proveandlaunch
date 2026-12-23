# The automatic bug fixer

Errors people hit while using the live app are caught, cleaned and put on a private problem list. Every 3 hours a
scheduled Claude session reads that list, fixes code bugs test-first, and, when every safety rail passes, merges the
fix into `main`, which Workers Builds deploys to production. Everything else waits for a person.

Design history: `watch/2026-12-05-error-cost-watch-design.md` in the project files (the cost watch half is not built yet).

## How a problem gets on the list

| Where | What is recorded | Code |
| --- | --- | --- |
| Server pages, actions, routes | every uncaught error, under its route pattern | `instrumentation.ts` → `recordProblem()` |
| Background jobs (every few minutes) | each failed step | `app/api/jobs/run/route.ts` → `jobFailed()` |
| People's browsers | errors on the error screens that never reached the server | `components/ui/ErrorState.tsx` → `/api/ops/report` |

Before storing: emails, phone numbers, keys, tokens, ids, quoted values, long numbers and query strings are blanked
(`platform/ops/clean.ts`). No business names, no request bodies, no cookies. Repeats of one error are one row with a count.

Each problem is sorted:

- **Claude fixes**: a code bug.
- **Needs you**: a missing setting or secret, a refused key, credits, a card, a subscription. Alerts at once.
- **Just watching**: network blips. Promoted to Claude after 5 in a day.

Alerts (Slack/email through the existing alert sender, and Console → Security): a needs-you problem, 50+ of one error in
an hour, every fix that goes live, every rollback, and any live fix whose error comes back.

## What the fixer may do on its own

A fix merges itself only when **all** of these hold:

1. It is for a server or background-job error. Browser reports can be sent by anyone, so their fixes always wait for a person.
2. It came with a test that failed before the fix and passes after it.
3. Lint, type check and the full test suite (with coverage floors) pass locally and in CI.
4. The safety gate passes (`platform/ops/gate.ts`, run from **main's** copy, locally and in CI's `autofix-gate` job). It
   refuses: migrations and the database layer, sign-in, roles and permissions, security helpers, billing, payments and
   Stripe, provider keys, webhooks, OAuth, the background job runner, deploy/build/test settings, dependencies, CI, engines,
   the fixer's own rules (gate, feed, cleaning, feed route), more than 300 changed lines, deleted or renamed files,
   switched-off or removed tests, and risky patterns (eval, raw HTML, secrets, row-security or role changes).
5. A security review of the diff finds nothing (tenant isolation, permission checks, input validation, no personal data
   in logs, no secrets).
6. The problem doesn't look like a security hole. The repo is public, so those never become a public PR: the fixer hands
   them to a person instead.
7. Fewer than 3 automatic fixes went live in the last 24 hours, and this problem hasn't already come back twice.

Otherwise it opens the PR (or none) and hands the problem to a person, which raises an alert.

## Rollback

- **Automatic:** after a merge the fixer checks `/api/health`. If the site is unhealthy, or the error comes back, it
  reverts its own merge (`git revert`, a PR on `autofix/revert-…`, merged when CI is green) and raises a high alert.
- **By hand, fastest:** Cloudflare dashboard → Workers → proveandlaunch → Deployments → pick the previous one → Rollback.
- **By hand, in code:** revert the auto-fix PR on GitHub (Revert button), merge it; Workers Builds deploys it.
- **Stop the fixer:** pause the scheduled task "Auto bug fixer" in claude.ai, or delete the `WATCH_FEED_TOKEN` Worker
  secret (the feed switches off). To stop one problem: Console → System health → Problems → Stop fixing.

## Setup (once)

1. Apply `shared/db/migrations/0079_ops_problems.sql` in the Supabase SQL editor (`set local role proveandlaunch_owner;`)
   before merging the PR that adds it.
2. Make a random token, 32+ characters, and add it twice, as the same value:
   - Cloudflare → Workers → proveandlaunch → Settings → Variables and Secrets → add `WATCH_FEED_TOKEN`, type **Secret**.
   - Claude project settings → Cloud environment "mirofish" → network secret for host `proveandlaunch.ajibola-2bb.workers.dev`,
     header `Authorization`, value `Bearer <token>`. The proxy adds it, so the token is never visible to the fixer session.
3. The environment must allow `proveandlaunch.ajibola-2bb.workers.dev` (done 2026-12-09).
4. Slack webhook (`ALERT_SLACK_WEBHOOK_URL`) or alert email so the alerts reach you outside the console.

## The fixer's instructions

The scheduled task carries these instructions itself (a branch can't change them). Kept here for reference; keep both in step.
See `docs/auto-fixer-prompt.md`.
