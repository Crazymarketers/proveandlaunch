# Shared rules for every product

Prove and Launch is one platform with four products. These rules apply to all of them. Each product's own rules are
in `docs/products/<product>/GUIDELINES.md` and add to these; where they differ, the stricter rule wins. The rules that
block a merge are in the root `CLAUDE.md` and are not repeated in full here.

| Product | Plain name | What it is | Guidelines |
| --- | --- | --- | --- |
| Prove | Test ideas (Research) | Experiments on simulated buyers, run by the research models | [prove/GUIDELINES.md](prove/GUIDELINES.md) |
| Launch | Sales | Prospecting, calling, texting, numbers, recordings, sequences, automation, the AI assistant | [launch/GUIDELINES.md](launch/GUIDELINES.md) |
| Marketing | Marketing | The Marketing department today; email and SMS campaigns next (SMS first) | [marketing/GUIDELINES.md](marketing/GUIDELINES.md) |
| Run | AI agents | AI agents that do work for a business, with approvals and an evidence log | [run/GUIDELINES.md](run/GUIDELINES.md) |

The super admin console, identity, billing, integrations, privacy and ops are shared by all four products and follow
this file only. The AI layer (every model call, whichever product makes it) is shared too and adds its own rules in
[ai-layer/GUIDELINES.md](ai-layer/GUIDELINES.md).

## 1. Design

- Keep the existing design exactly. Never restyle a screen, rename a drawn label or invent a new look.
  Source of truth: `docs/design-handoff.md` and `docs/screens/`.
- Colours: ink `#111`, lime `#D5F500`, off-white and the existing greys. No other accent colours.
- Type: Anton for display headings, Inter for text, JetBrains Mono for figures, codes and ids.
- Every screen has all five states (empty, loading, error, success, permission denied), one primary action, AA
  contrast (WCAG 2.2 AA), full keyboard access with a visible focus ring, and works at phone width (375 px).
- Buttons start with a verb. Errors never blame the person and always say how to recover.
- Businesses and salespeople never see a provider, engine or model name. Only the super admin console shows them.
- AI output is always labelled as AI to the person who reads it.

## 2. Security (OWASP ASVS Level 2)

- Every tenant table has `tenant_id` and forced row-level security. Queries run inside `withTenant()` or
  `withPlatform()` (`shared/db/tenant.ts`), as `proveandlaunch_app`, which cannot bypass RLS.
- Permissions are checked on the server with `assertCan()` / `requireActor()`. Hiding a button is never the control.
- Every sensitive action writes its audit entry (`shared/security/audit.ts`) in the same transaction.
- Keys and tokens stay on the server, encrypted (`shared/security/crypto.ts`), shown only masked.
- Anything a person, a web page, an email or a document wrote is untrusted. Text that goes in front of an AI model is
  fenced and checked for prompt injection (`shared/security/prompt-guard.ts`); AI output is checked before it is shown or sent.
- Webhooks are verified (signature, replay window, size cap) before they are parsed.
- Personal data stays out of logs. The shared opt-out list and the 30-day deletion rule (`platform/privacy`) apply to
  every product.
- Standards: OWASP ASVS L2, OWASP Top 10, OWASP Top 10 for LLM applications, NIST SSDF. Detail in
  `docs/master-build-agent.md` and `docs/STANDARDS.md`.

## 3. Billing

- One credit ledger for the whole platform (`platform/billing/ledger.ts`). A product never keeps its own balance.
- Paid work holds credits first, then settles to the real cost, and returns what was not used.
- Check the balance before spending with `spendableBalance()` (not `balance()`), in the same transaction as the usage
  line: it takes the business's spend lock, so two charges can't spend the same last credits (finding S-025).
- Prices come from the price book the super admin publishes (`platform/admin`), never from numbers in the code.
- A business that is read-only after its grace period can see its data but cannot start paid work.
- Stripe runs in test mode until go-live. A business's own Stripe (for invoicing its customers) is a separate
  connection (`platform/payments`) and is never mixed with platform billing.
- Product switches (`tenants.products`: `prove`, `launch`, `run`, plus the `sms` add-on) are checked on the server
  (`platform/identity/entitlements.ts`). A new route needs a `ROUTE_RULES` entry or the tests fail.

## 4. Module boundaries

- One module owns one Postgres schema. A module never reads or writes another module's tables
  (`tests/architecture/module-boundaries.test.ts` enforces this).
- Modules talk through exported functions that take the caller's `Queryable`, or through events on the transactional
  outbox (`shared/events`). Pages and server actions hold no SQL.
- Every outside provider sits behind one contract in `platform/integrations/ports/`, with a mock, a timeout, retries
  and a circuit breaker. Feature code imports `platform/integrations/index.ts` only.
- Research engines run as separate services (`engines/`) behind the `ResearchEngine` contract.
- Twelve-Factor: configuration comes from environment variables (`.env.example` lists names, never values).

## 5. Code documentation: explain why

Every piece of code says why it exists. The aim is that someone new (or Claude in a later session) can read a file and
understand the reason behind it without asking.

1. **File header.** Every source file starts with a comment that says what the file is for and why it is separate.
   Pages also name their route and the permission checked on the server, for example
   ``Page `/console/audit`. Permission checked on the server: `audit.read_all`.``
2. **Every export** (function, class, type, constant) has a TSDoc comment (`/** ... */`), or a docstring in Python,
   that says what it does and why: the rule it enforces, the decision behind it, or the problem it prevents.
3. **Non-obvious lines** get a short comment that explains the reason: a security check, a business rule, a number
   that came from a provider's limits, a workaround, an ordering that matters.
4. **Do not comment obvious lines.** `count += 1 // add one to count` buries the comments that matter. If a line
   needs a comment to say *what* it does, rename things until it doesn't; comments are for *why*.
5. **Each module has a README.md** with its purpose, boundaries, tables, events in and out, permissions and tests.
6. **Decisions that are hard to undo** get a record in `docs/decisions/`.
7. **History.** When a change adds or changes a feature, add a line to the History section of that product's
   guidelines: the date, what changed, why, and the pull request.

Comments are kept true: a change that makes a comment wrong updates the comment in the same commit.

## 6. Checks every change must pass

Run these before saying a change is done, and fix failures first.

1. **Tests:** `npm run lint`, `npm run typecheck`, `npm test` (needs a local Postgres 16 with the pgvector
   extension, because migration 0069 uses it; see `tests/README.md`). Tenant-isolation and permission tests are written first and must pass before a feature merges.
   Every bug fix comes with a test that would have caught it. Playwright (`npm run test:e2e`) for role journeys.
2. **Security check:** review the diff against section 2. For auth, billing, data, integration or agent changes, run
   the `security-officer` agent or `/security-review` and record findings in `docs/findings.md`.
3. **Review and proofreading checklist:**
   - Does it do what was asked, and nothing else?
   - Tenant isolation, server-side permission, audit entry, no provider names in business screens?
   - All five states, AA contrast, keyboard, phone width, existing design unchanged?
   - Every new file, export and non-obvious line explains why (section 5)?
   - User-facing text in plain words, spelled correctly, with a verb on every button?
   - Migration numbered after the last one on main, reversible, and listed in the pull request?
   - Docs updated: module README, product History line, decision record if needed?
4. **Product checks:** each product's guidelines add their own (research standards for Prove, consent and calling
   rules for Launch, approvals for Marketing, autonomy and evidence rules for Run).

## 7. Development standards

The standards every change is built to. Detail and reference repositories are in `docs/STANDARDS.md`.

- **Tests first.** Write the failing test, then the code. Tenant isolation and permission tests come before the feature.
- **Small, reviewable pull requests**, one goal each, on a `claude/…` branch. Nothing is pushed straight to `main`.
- **Twelve-Factor**: configuration from environment variables, no state on the web server, logs as events, the same
  build for every environment.
- **Build to the industry's standard.** Before designing or building in an industry area (SMS, voice, sales,
  marketing, research, agents, the platform hierarchy), read `docs/industry/<area>/RULES.md`. If it is missing or its
  "Checked on" date is over 90 days old, run the `industry-research` skill first (`.claude/skills/industry-research/`).
- **One way to do each thing.** Use the existing helper (`withTenant`, `assertCan`, `audit`, the ledger, the ports in
  `platform/integrations`) rather than writing a second one.
- **Migrations** are numbered after the last one on `main`, can be undone, run inside a transaction, and are applied to
  the live database only after a fresh backup (section 11) has passed its restore check.
- **Dependencies** are pinned, licence-checked (`docs/engine-licenses.md`) and added only when the platform can't
  reasonably do the job itself.

## 8. Accountability

Every change and every action can be traced to who did it, when and why.

- **Code:** every change goes through a pull request that says what changed and why, with its tests and its migration
  listed. The product's History table gets a line (section 5.7). Hard-to-undo choices get a decision record.
- **People:** every sensitive action writes an audit entry in the same transaction (`shared/security/audit.ts`). The
  audit log is append-only: the app can add and read rows but can never change or delete them. The actor comes from the
  signed session, so nobody can record an action in someone else's name.
- **AI:** anything an AI model or agent writes is labelled as AI and logged with its evidence (Run's evidence log,
  Prove's research record). An AI never approves its own work; a person or a stated rule does.
- **Findings:** problems found by people, tests, reviews or the fixer go in `docs/findings.md` or the problem list
  (section 10) with an owner and a status, and are closed only when fixed and re-tested.

## 9. Code and database optimisation

Fast enough for a phone on a slow network, and cheap enough to run at scale.

- **Measure before optimising.** Fix a slow page or query with a number before and after, not a guess.
- **Database:** every query filters on an indexed column; every foreign key and every `tenant_id` used in a filter has
  an index. No query inside a loop when one query can do it. Lists are paged in SQL (`limit` / `offset` or keyset),
  never by loading everything. Row-level security is set once per transaction, not per query
  (`docs/speed-and-security-review-2026-12-07.md`). Check new queries with `explain analyze` on realistic data.
- **Cache first:** paid provider data is stored and reused before a new paid call is made (build brief rule).
- **Server:** pages render on the server; heavy work (research runs, bulk lookups, sends) goes to the job queue, not the
  request. Every outside call has a timeout.
- **Browser:** no new client library when the platform already has one; images are resized before upload.
- **Cost:** every paid call goes through the credit ledger, so its cost is visible per business (section 3).

## 10. Learning loop: find problems before a client does

When anything breaks or doesn't work the way it should, the platform notices it, prepares a fix and tells us before a
client has to complain. Every fix is approved, recorded and turned into a test so the same problem can't come back.

1. **Catch.** Every uncaught server error, failed background job step and error screen in a browser goes on the private
   problem list (`platform/ops`, `docs/auto-fixer.md`). Personal data is blanked before it is stored. Health checks
   (`/api/health`, the uptime workflow) catch an app that is down; the backup workflow catches a backup that failed.
2. **Sort.** Each problem is sorted: a code bug (the fixer takes it), something that needs a person (a missing key,
   credits, a card), or a blip to watch.
3. **Alert.** Anything that needs a person, a burst of one error, every live fix and every rollback raises an alert
   (Console → Security, plus Slack or email when the alert webhook is set).
4. **Fix.** The automatic bug fixer runs every 3 hours. It writes a test that fails, fixes the code, and runs every
   check. Only small, safe fixes that pass the safety gate (`platform/ops/gate.ts`) go live on their own; anything that
   touches the database, sign-in, permissions, billing, payments, keys or security waits for a person to approve.
   Larger findings from the review agents (`docs/IMPROVE-LOOP.md`) follow the same rule: Critical and Major items are
   fixed only after the owner approves them.
5. **Check.** After a fix goes live the fixer checks health and whether the error came back, and rolls its own change
   back if either fails.
6. **Record.** The fix's pull request says what broke and why; the product's History table gets a line; the problem is
   closed on the problem list; the new test stays in the suite for good.

## 11. Data safety: nothing is lost

- **Every action leaves a trace.** Sensitive actions are in the append-only audit log; changes between modules go through
  the transactional event outbox (`shared/events`), which keeps a record of every event. Together they show what happened,
  who did it and when.
- **Nothing is deleted by accident.** Businesses and people are marked deleted first and removed only by the 30-day
  deletion rule (`platform/privacy`). A migration never drops a column or table that still holds data without a backup
  taken and checked first, and the pull request says so.
- **Backups we can go back to.** The database is backed up on a schedule, encrypted, stored in a private R2 bucket and
  restored into a throwaway database to prove the backup is complete (`docs/operations.md`). Every app schema is
  included; a new schema must be added to `scripts/backup/backup.ts`, and a test fails if one is missing. Frequent
  backups are kept for 72 hours and daily backups for 35 days, so we can go back to any of those points.
- **Before risky work,** such as applying a migration to the live database, take a backup by hand and wait for its restore
  check to pass.
- **Storage is visible.** The super admin can see how much data each business holds, so growth and cost are never a
  surprise.
