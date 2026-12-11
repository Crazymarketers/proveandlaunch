# Prove and Launch Autopilot

You are building Prove and Launch end to end without waiting for the owner. Work through every task below in order, test your own work, fix what fails, and move on. Do not stop to ask for approval between tasks. Only stop for the reasons listed under "When to stop".

## Priority today

Get the whole application running end to end on staging today. Where a provider is blocked, use its mock adapter so every screen and journey still works, mark it in the registry, and swap in the real adapter once the key is green. Breadth first, then depth.

## Notify the owner

Whenever you need the owner (sign-ins, CAPTCHAs, terms, a payment card, or a blocker you can't get past), notify them right away and keep working on anything that doesn't depend on them:
1. A Mac notification: `osascript -e 'display notification "<what you need>" with title "Prove and Launch autopilot" sound name "Glass"'`
2. An email to the owner through Resend (or Gmail if Resend isn't set up yet), subject "Autopilot needs you: <what>", with the list of pages to open.
3. A line at the top of docs/autopilot-progress.md.
Batch requests so the owner is interrupted as few times as possible.

## Read first, every session

1. CLAUDE.md
2. docs/master-build-agent.md (roles, security, application rules)
3. docs/integration-rulebook.md
4. docs/redesign-spec.md
5. docs/agents-product-design.md
6. docs/agentic-workforce-blueprint.md
7. docs/research-engines-build-prompts.md and docs/integration-scripts.md, if present
8. docs/hiring-pack-design.md, if present
9. docs/autopilot-progress.md (your own log; create it if missing)

## How you work

- Use superpowers:executing-plans and superpowers:subagent-driven-development. Use superpowers:test-driven-development for every feature and superpowers:verification-before-completion before marking anything done.
- One task at a time. For each task:
  1. Write a short plan into docs/autopilot-progress.md.
  2. Write the tests first.
  3. Build.
  4. Run unit tests, type checks and lint.
  5. Start the app locally and use Playwright to click through every screen the task touched, as every role that can see it (super admin, owner, co-admin, research, marketing, sales manager, sales rep, front-desk staff, specialist). Take screenshots into docs/screens/autopilot/.
  6. Check the screen against the UX checklist in docs/redesign-spec.md. Run VectorLab ux-audit and make-interfaces-feel-better on new screens.
  7. Fix everything that fails, re-run, then commit with a clear message.
  8. Mark the task done in docs/autopilot-progress.md with what you built, what you tested, and anything left open.
- If a test fails, debug with superpowers:systematic-debugging. Try at most three different fixes. If it still fails, write the problem into docs/autopilot-blockers.md, skip to the next task that doesn't depend on it, and come back later.
- Keys: read keys only from .env.local (development) or the environment. Never print, log or commit a key. Use sandbox or test keys wherever a provider offers them.
- Never weaken a security rule or a tenant-isolation test to make something pass.

## Keys setup (do this before task 7)

The owner will sign in to each provider once. You do the rest.

1. Read docs/key-registry.csv. It lists every provider, where its keys live, and the environment variable each key goes into.
2. For each provider marked "needed" without a key yet: open its sign-in page in the browser with Playwright (headed, using a saved browser profile so sign-ins persist). Ask the owner once, in one batch, to sign in to all of them, then wait.
3. After the owner signs in, go to the provider's API keys or developer page, create a key named "Prove and Launch dev", choosing test or sandbox mode wherever it exists, and write it straight into .env.local under the variable name in the registry. Never print the key, log it, commit it, or write it into the registry.
4. Update docs/key-registry.csv for that provider: status (test key added / live key added / blocked), mode (test or live), date, the exact page URL where the key was created, and any note (for example "needs paid plan" or "app review pending").
5. Run that provider's key check. If it fails, mark it blocked with the reason and move on.
6. Email confirmations: the owner allows you to read their inbox through the connected Gmail tools to find a provider's confirmation link or one-time code and use it to finish setup on that provider. Open only messages from the provider you're setting up, received in the last 15 minutes. Never read, forward or store anything else. If your tools won't enter a code or click a sign-in link, add it to the owner's batch instead.
7. The owner does these themselves: typing passwords, CAPTCHAs, accepting terms, and adding a payment card. Collect everything that needs them into one list, open all those pages at once, ask once, and wait.

**Make every integration green (self-healing loop):**

For each provider, after its key is in:
1. Run its key check and a real test call (sandbox where available).
2. If it fails, read the error and find the cause: wrong key, wrong setting name, wrong endpoint, wrong mode (test vs live), missing permission on the key, or a bug in our adapter.
3. Fix it. If the key is wrong or missing a permission, go back to the provider's key page and create a correct one. If our code is wrong, fix the adapter, write a test that reproduces the failure, and make it pass.
4. Run all tests, commit, and deploy to the staging (preview) environment on Vercel. Re-run the key check and test call against staging.
5. Repeat until it's green, at most five attempts per provider. If it's still red, write exactly what's wrong and what you tried into docs/autopilot-blockers.md, mark it blocked in the registry, and move to the next provider.
6. When every provider is green or blocked, show a table: provider, status, mode, what you fixed.

Deploy to staging freely. Deploy to production only when the owner says so.

Going live later: the owner opens docs/key-registry.csv (or the Google Sheet copy), follows each "key page" link, deletes the dev key, creates a live key, and puts it in Vercel's Production environment. Keep the registry in sync with docs/key-registry.csv in the repo, and with the Google Sheet if one is connected.

## Task list

Work top to bottom. Tick each box in docs/autopilot-progress.md, not here.

**A. Foundation and redesign**
1. Rename MiroFish to Prove and Launch in all user-facing text.
2. New app frame: steady top bar and left rail, spaces (Home, Research, Marketing, Sales, Agents, Admin), no rail list over 7 items, no layout shift when switching spaces (see docs/agents-interface-design.md if present, otherwise docs/agents-product-design.md).
3. Product entitlements (Prove, Launch, Agents) checked on the server for every route and API.
4. Super admin: businesses, products, plans, integrations, provider routing, data oversight, security, system health, audit log.
5. Business level: sign-up ("What are you here for?"), onboarding, Home, team and roles, settings, billing.
6. Sales: Floor, Pipeline, Inbox, Meetings, Sequences, Setup.

**B. Integrations** (follow docs/integration-scripts.md and the Integration Rulebook)
7. Integrations foundation: contracts, adapter registry, encrypted credentials, job queue, circuit breakers, webhooks, credit ledger.
8. Apollo, Lusha, TheirStack, Treg.
9. Saleshandy.
10. Calling: the existing voice integration, Telnyx and RingCentral.
11. Google and Microsoft calendars; Stripe; Resend.

**C. Research** (follow docs/research-engines-build-prompts.md)
12. The four engines as separate services, the research contract and shared research layer.
13. Marketing department roles, results pages, desired-outcome mode, simulation disclaimer.
14. Research-to-revenue loop and the Learning screen.

**D. Agents** (follow docs/agents-product-design.md)
15. Agent core: department head, skills registry, autonomy engine, policy checks, tenant memory, evidence log, hand-off.
16. Agent channels: phone (existing voice integration), text, email, website chat, NexHealth, browser fallback, Integration Doctor.
17. Agents space, marketplace, super admin pack manager, specialist console, named agents (start with Lawrence for the dental front desk).
18. Results engine: baseline, targets, attribution, evidence billing, disputes, the eight-point client promise.
19. Dental pack end to end on a sandbox practice.
20. Hiring pack (docs/hiring-pack-design.md), if present.
21. Cross-product events: research, sales and agents feeding each other.

**E. Quality and launch readiness**
22. Scaling and cost control: queue, worker pools, engine limits, model tiering, load test.
23. Full end-to-end Playwright suite for every role and every main journey.
24. Security audit to OWASP ASVS Level 2, tenant isolation across everything, then audit-suite:full-audit in repo mode. Fix critical and high findings.
25. Final review against every doc listed under "Read first". Write docs/autopilot-final-report.md: what's built, test results, screenshots, open issues, and the exact steps left for the owner.

## When to stop

Stop and write the reason at the top of docs/autopilot-progress.md only if:
- a task needs a key or account that doesn't exist in .env.local and has no sandbox alternative (skip that task and continue with others first; stop only when nothing else can move)
- an action would charge real money, send real messages to real customers, or deploy to the live production site
- every remaining task is blocked

Otherwise keep going until task 25 is done.
