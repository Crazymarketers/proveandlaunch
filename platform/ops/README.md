# ops: the problem list and the automatic fixer's feed

Owns schema `ops` (migration `0079_ops_problems.sql`). Platform-only: businesses never see any of it.
How the whole loop works, its safety rails and how to roll back: [docs/auto-fixer.md](../../docs/auto-fixer.md).

| File | What it does |
| --- | --- |
| `clean.ts` | Pure: cleans error text (no emails, phones, keys, ids, quoted values), groups by fingerprint, first sort (Claude fixes / needs you / watch). Protected by the gate. |
| `problems.ts` | `recordProblem()` (never throws, 60 writes a minute per isolate), spike / needs-you / came-back alerts, `listProblems()` for the Health page. |
| `commands.ts` | `setProblemStatus()`: the super admin stops or restarts automatic fixing for one problem. `assertCan('platform.console')`, audited. |
| `feed.ts` | What the scheduled fixer may read (its queue, live fixes being watched, merges left today) and write (the next step of one fix, in order). Audited, alerts on live / rolled back / needs you. Protected by the gate. |
| `gate.ts` | Pure: may an automatic fix merge itself? Refuses protected areas (money, sign-in, permissions, keys, migrations, deploy, CI, the fixer's own rules), changes with no test, big changes, deletions, switched-off tests and risky patterns. |

Where problems come from: `instrumentation.ts` (every uncaught server error), `app/api/jobs/run/route.ts` (each failed
background step), `components/ui/ErrorState.tsx` → `app/api/ops/report` (errors in a person's browser).
Doors: `app/api/ops/feed` (fixer, `WATCH_FEED_TOKEN`), `app/api/ops/report` (browser, same origin, rate-limited).
Tests: `platform/tests/ops/`.
