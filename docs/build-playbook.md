# MiroFish Build Playbook: Design to Deployment

Dec 1, 2026 · Ajibola

Work through six stages in order: setup, design, build, integrations, test, deploy. Each step says where to go, which document to attach and the exact prompt to paste. Don't start a stage until the one before it is approved.

## The documents you need

| Document | Use it in | What it does |
|---|---|---|
| redesign-spec.md | Stage 1 (design) | Tells Claude what to design, to which standards, in which order |
| master-build-agent.md | Stages 2, 4, 5 | Roles, security, architecture and the application rules for the code |
| integration-rulebook.md | Stage 3 | The rules and go-live checklist every integration must pass |

The build-plan.md and design-brief.md are background only. The three above replace them.

## Where each stage happens

| Stage | Tool |
|---|---|
| Design | Claude chat, Design canvas |
| Build, integrations, test | Claude Code, with your MiroFish project folder connected |
| Deploy | Claude Code plus GitHub, Vercel and a hosted Postgres (Supabase or Neon) |

## Stage 0: Setup

Get the tools and accounts ready once. This takes about an hour.

- [ ] Turn on these plugins in claude.ai: Design (Anthropic), audit-suite, VectorLab UI/UX, Superpowers, Playwright, Humanizer
- [ ] Install Claude Code on your computer and sign in
- [ ] Create accounts: GitHub, Vercel, Supabase (or Neon), Stripe (test mode)
- [ ] Make one GitHub repo for MiroFish and clone it to your computer
- [ ] Save the three documents as files in the repo: `docs/redesign-spec.md`, `docs/master-build-agent.md`, `docs/integration-rulebook.md`
- [ ] Keep MiroFish running on localhost:3001 so Claude can see the current design

**Prompt to run first in Claude Code (inside the repo):**

```
Read docs/master-build-agent.md, docs/redesign-spec.md and docs/integration-rulebook.md.
Create CLAUDE.md at the repo root that summarises the product, the roles, the build order (super admin, business, sales), the application rules and the security standard, and tells every future session to follow those three documents.
Then look through the existing code and list: what exists, what is missing, what we must build next. Don't change any code yet.
```

CLAUDE.md is read by Claude Code at the start of every session, so the rules never get forgotten.

## Stage 1: Design

Design every screen before coding, one phase at a time, in a Claude chat. You approve each phase before the next.

1. **Kick off.** Open a new Claude chat, attach MiroFish-Redesign-Spec.md and a few screenshots of localhost:3001 (home, model picker, sales screens).
   ```
   Use the attached MiroFish Redesign Spec. Turn on the skills it lists.
   Restate the product in five sentences, then give me: what exists, what is missing, what we must build next, and the full list of screens for Phase 1 (super admin), Phase 2 (business) and Phase 3 (sales).
   Wait for my approval before designing anything.
   ```
2. **Design system first.**
   ```
   Before any screens, extract the MiroFish design system from the screenshots into a Design System: colours, type scale, spacing, radius, shadows, buttons, inputs, tables, cards, nav, badges, empty states. Keep the current look exactly.
   ```
3. **Phase 1: Super admin.**
   ```
   Design Phase 1 (super admin) from the spec, one screen at a time: sign-in with MFA, overview, businesses list and detail, integrations, plans, audit log, security alerts, system health.
   For each screen, design all five states. After each screen run make-interfaces-feel-better, web-design-guidelines and ux-audit, fix what they find, then show me.
   ```
4. **Phase 2: Business level.**
   ```
   Phase 1 is approved. Design Phase 2 (business level) the same way: sign-up and onboarding, owner dashboard, team and roles, company settings, billing.
   ```
5. **Phase 3: Sales.**
   ```
   Phase 2 is approved. Design Phase 3 (sales), extending the approved sales design: prospect search and lists, pipeline, lead and company detail, activity logging with outcome tags, AI sales assistant, my dashboard.
   ```
6. **Review and hand off.**
   ```
   Run audit-as-design-eng, audit-as-ux-eng and audit-as-a11y-eng across all three phases. Fix the findings.
   Then write a handoff: every screen, its route, the role that sees it, the components it uses, its states, and open questions.
   ```

Save the handoff as `docs/design-handoff.md` in the repo, plus exported screens in `docs/screens/`.

## Stage 2: Build

Build in Claude Code, in this order. Each step ends with tests passing and your approval. Start each step with a plan, never straight into code.

1. **Plan the build.**
   ```
   Use superpowers:brainstorming and superpowers:writing-plans.
   Read CLAUDE.md, docs/master-build-agent.md and docs/design-handoff.md.
   Write docs/build-plan.md: folder structure for the modules (identity, admin, business, sales, integrations, ai, billing), database schema with tenant_id on every table, the event list, and a step-by-step task list for steps 2 to 6 below. Wait for my approval.
   ```
2. **Foundation.**
   ```
   Build the foundation from docs/build-plan.md: Next.js + TypeScript + Tailwind, Postgres with row-level security, auth with Argon2id password hashing, MFA, secure sessions, roles (super admin, owner, CMO, sales) checked on the server, audit log, and the design system as shared components.
   Write tests first for tenant isolation and permissions (superpowers:test-driven-development). Nothing else ships until they pass.
   ```
3. **Super admin.**
   ```
   Build Phase 1 (super admin) exactly as in docs/design-handoff.md and docs/screens/. Use mock integration data for now. Every screen needs all five states and server-side permission checks. Show me when done.
   ```
4. **Business level.**
   ```
   Build Phase 2 (business level) from the handoff: sign-up, onboarding, owner dashboard, team invites and roles, settings, billing with Stripe in test mode.
   ```
5. **Sales.**
   ```
   Build Phase 3 (sales) from the handoff: prospect search and lists, pipeline, lead and company detail, activity logging with outcome tags, and my dashboard. Prospect data comes through the integrations module contract (findCompanies, findContacts, enrichContact) using a mock adapter for now.
   ```
6. **AI sales assistant.**
   ```
   Build the AI sales assistant: lead research before a call, talking points, follow-up drafts, meeting summaries, hot-lead flags, next-action suggestions. It only ever uses the current tenant's data, shows its sources, and the rep approves before anything is sent. Guard against prompt injection from imported lead data.
   ```

After every step, paste this:

```
Check this step against the security, engineering and UX checklists in docs/master-build-agent.md. Run all tests. Use superpowers:verification-before-completion. List anything that fails and fix it before telling me it's done.
```

## Stage 3: Integrations

Replace the mock adapter with real providers one at a time. Each one must pass the Rulebook's go-live checklist before the next starts.

**Order:** Stripe (live billing) → TheirStack → Apollo → Lusha → Treg → calling and email provider → Meta and Google (later, with the Ad model).

- [ ] Before each provider: read its API terms on storing and reusing data, and note the answer in the Rulebook's provider register
- [ ] Put API keys in the vault or Vercel environment variables, never in code

**Prompt for each provider (swap in the name):**

```
Read docs/integration-rulebook.md and the integration rules in docs/master-build-agent.md.
Build the Apollo adapter behind the existing integrations contract (findCompanies, findContacts, enrichContact). Requirements:
- normalise responses into our data model and record source, date retrieved and last verified
- check our data store first and only call the provider when the record is missing or stale, and only store and reuse data as the provider's terms allow
- run calls as background jobs with retries, rate limits, timeouts and a circuit breaker
- keys server-side only, managed only from the super admin integrations screen
- show status, credit balance, last sync and errors on that screen
Then go through the Rulebook's go-live checklist item by item and tell me which pass and which don't.
```

**Calling and email** need extra items from the Rulebook: recording-consent message, unsubscribe link, sending limits, SPF/DKIM/DMARC per client domain, Do Not Call and A2P 10DLC registration for texts.

## Stage 4: Test and audit

Run these four checks before anything goes live. Fix everything marked critical or high.

1. **End-to-end tests.**
   ```
   Use Playwright to write end-to-end tests for every role: super admin creates a business, owner signs up and invites a CMO and a sales rep, sales builds a list and logs a call, and each role is blocked from the others' screens. Include a test that one business can never see another's data. Run them and fix failures.
   ```
2. **Security audit.**
   ```
   Audit the codebase against OWASP ASVS Level 2 and the security standard in docs/master-build-agent.md: auth, sessions, access control, tenant isolation, input validation, secrets, logging, rate limits, AI prompt injection. Write docs/security-audit.md with each finding, its severity and the fix, then fix critical and high.
   ```
3. **Full product audit.**
   ```
   Run audit-suite:full-audit in repo mode. Then run VectorLab ux-audit on every screen at 375px and 1440px. Fix critical and high findings and list the rest.
   ```
4. **Pilot with real users.** Give access to 3–5 friendly businesses (for example, Baaraku clients) on staging for two weeks. Collect what confuses them.
   ```
   Here is the pilot feedback: [paste]. Group it into themes, rank by impact, and propose fixes. Wait for my approval before changing anything.
   ```

## Stage 5: Deploy

Use three environments: development (your computer), staging (pilot) and production (paying clients). Code only reaches production through staging.

1. **Set up deployment.**
   ```
   Set up deployment following Twelve-Factor: GitHub Actions that run lint, type checks, unit tests and Playwright tests on every pull request; Vercel for the app with separate staging and production projects; Supabase (or Neon) Postgres with separate staging and production databases; database migrations that run automatically; environment variables per environment. Write docs/deploy.md explaining each step so I can follow it.
   ```
2. **Production readiness.**
   ```
   Run audit-suite:audit-as-prod-readiness. Then add: error monitoring (Sentry), uptime checks, daily database backups with a tested restore, security headers, rate limiting, and an admin alert when a provider circuit breaker trips. Confirm each one works.
   ```
3. **Go live.** Point your domain at Vercel, switch Stripe to live keys, and invite your first paying client.

## Launch checklist

- [ ] All tests pass on staging
- [ ] Security audit: no critical or high findings open
- [ ] Tenant isolation test passes in production
- [ ] Backups run, and one restore has been tested
- [ ] Every live integration has passed the Rulebook checklist
- [ ] Provider terms confirmed for storing and reusing data
- [ ] Privacy policy and terms of service published (have a lawyer review them)
- [ ] Recording-consent and unsubscribe flows working
- [ ] Super admin MFA on
- [ ] Monitoring and alerts reaching your phone

After launch, the next phase is research (Idea and Ad models) and the CMO workspace, built the same way: design, build, test, deploy.

---
*AUTOPILOT.md now runs these stages automatically, and IMPROVE-LOOP.md keeps improving the app after launch.*
