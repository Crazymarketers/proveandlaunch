# Full Spectrum Audit: ProveAndLaunch repo health + screen-by-screen UX audit

**Date**: 2026-12-03
**Mode**: Repo Health (whole codebase on `main` at 7c8dac7), plus a live UX audit of every screen
**Source**: `main` → branch `claude/project-thread-r1vwu3`
**Lenses Run**: 9/10
**Lenses Skipped**: Backend Engineer (the lens is written for Rust/Tauri; the server-side TypeScript modules were reviewed under Structural, Production Readiness and Performance instead). Security is out of scope here: the separate "Audit security against OWASP ASVS L2" thread owns it.

**How the UX audit ran**: a local copy (Postgres 16, `next dev`) with the fictional demo seed, plus 12 demo leads and 4 prospect lists created through the sales module so the sales screens have data. A Playwright crawler signed in as each role (signed out, super admin, owner, salesperson), followed every in-app link, and on every screen at **375px and 1440px** ran axe-core (WCAG 2.0/2.1/2.2 A and AA), checked page-level horizontal overflow, tap targets under 24px, the number of lime primary buttons, the `h1`, console errors, and took full-page screenshots. 80 screens × 2 widths. Business and sales pages were also scanned for data provider names (rule 4).

**Baseline before changes**: 403/403 tests pass, `tsc` and ESLint clean.
**After changes**: 406/406 tests pass, `tsc` and ESLint clean, `next build` succeeds.

---

## Master Verdict: APPROVE WITH CHANGES

The codebase is in good shape: tenant isolation, server-side permissions, module boundaries and the five screen states are consistently applied, and axe found only one kind of WCAG violation across 160 screen renders. The high findings were in the seams between areas: the site root sent every business user to the staff-only console, a failed Undo announced "Undone", there was no CI in front of an auto-deploying `main`, and one screen fired a query per person in parallel on a single connection. All high findings are fixed in this branch; the medium and low ones are listed below for a decision.

## Verdict by Lens

| # | Lens | Verdict | Critical/High | Recommendations |
|---|------|---------|---------------|-----------------|
| 1 | Design Engineer | APPROVE WITH CHANGES | 0 | 3 |
| 2 | UX Engineer | APPROVE WITH CHANGES | 3 (fixed) | 5 |
| 3 | Frontend Engineer | APPROVE WITH CHANGES | 1 (fixed) | 2 |
| 4 | Backend Engineer | Skipped | – | – |
| 5 | Structural Engineer | APPROVE WITH CHANGES | 0 | 3 |
| 6 | Repo Maintainer | APPROVE WITH CHANGES | 1 (fixed) | 3 |
| 7 | Production Readiness | APPROVE WITH CHANGES | 2 (fixed) | 3 |
| 8 | DX Engineer | APPROVE WITH CHANGES | 1 (fixed) | 2 |
| 9 | Performance Engineer | APPROVE WITH CHANGES | 1 (fixed) | 2 |
| 10 | Accessibility Engineer | APPROVE WITH CHANGES | 3 (fixed) | 2 |

## All Critical and High Issues (fixed in this branch)

| # | Issue | Lens(es) | File(s) | Impact | Fix |
|---|-------|----------|---------|--------|-----|
| H1 | The site root redirected everyone to `/console`. A signed-in owner or salesperson opening the bare domain landed on "This console is for platform staff" with only a "Go to staff sign-in" button, a dead end. The 404 page also linked to `/console`. | UX, Structural | `app/page.tsx`, `app/not-found.tsx` | Every business user who types the domain is stuck | Root now routes by role (`shared/security/home.ts`, tested): staff → `/console`, business roles → `/app` (which passes salespeople to `/sales`), signed out → `/sign-in`. 404 links to `/`. |
| H2 | When an Undo failed, the toast showed the error and then immediately overwrote it with "Undone". | UX, Frontend | `components/ui/Toast.tsx`, `components/console/useRun.ts` | People believe a suspension, plan change, key revocation etc. was reversed when it wasn't | Undo reports success or failure; the toast says "Undone" only on success and keeps the error otherwise. A thrown undo shows "We couldn’t undo that…". Verified in the browser by failing the request. |
| H3 | The Undo toast vanished after 8 seconds with no way to pause it. | Accessibility (WCAG 2.2.1 Timing Adjustable), UX | `components/ui/Toast.tsx` | Keyboard and screen reader users often can't reach Undo in time | Timer pauses while the pointer or focus is on the toast, resumes on leave. Verified: still visible after 9s hovered. |
| H4 | No CI. `main` auto-deploys to Cloudflare and nothing runs tests, lint or types on a PR. | Production Readiness | `.github/workflows/ci.yml` (new) | A failing tenant-isolation test could ship to production unnoticed (CLAUDE.md rule 7 depends on it) | GitHub Actions on every PR and push to main: `npm ci`, lint, typecheck, full vitest suite against a Postgres 16 service. |
| H5 | The Team screen fetched each person's email with its own query, all fired in parallel on one transaction's connection (139 queries for the demo business). pg logs a deprecation for this and pg@9 removes it; the provider list on Integrations had the same pattern. | Performance, Production Readiness | `platform/business/overview.ts`, `platform/admin/console.ts`, `platform/identity/directory.ts` | Slow Team page now, broken after a pg upgrade | One batched `userEmails()` query; provider health loads one after another. New guard test `tests/db/one-query-at-a-time.test.ts` fails if two queries overlap on a connection. |
| H6 | Four scrolling tables had no keyboard access (axe "scrollable-region-focusable", serious) on owner Sales, Compliance and Reports. | Accessibility (WCAG 2.1.1) | `app/app/sales/SalesView.tsx`, `app/app/sales/setup/[section]/page.tsx` | At phone width keyboard users can't scroll to the hidden columns | `role="region"`, an `aria-label` and `tabIndex={0}`, matching `DataTable`. |
| H7 | Permission-denied pages had no `h1`, gave business users no way back, and showed staff the "you’re signed in as a business user" copy when they opened a business page. | Accessibility (WCAG 1.3.1), UX | `components/ui/States.tsx`, `app/forbidden.tsx` | Screen readers find no page heading; staff get a wrong explanation | Heading is an `h1`; a quiet "Back to your workspace" link sits under the design’s primary button; staff get their own copy with "Go to businesses". |
| H8 | README and CLAUDE.md start with `npm run db:up`, which didn't exist. `SEED_ADMIN_PASSWORD` was required by the seed but missing from `.env.example`. | DX, Repo Maintainer | `package.json`, `shared/db/up.ts` (new), `README.md`, `CLAUDE.md`, `.env.example` | The first command a new developer runs fails | `db:up` creates the database and roles on a local Postgres (refuses non-local hosts). `db:up`, `db:migrate` and `db:seed` read `.env.local`. Docs and `.env.example` updated. |

## Cross-Cutting Concerns

| Concern | Flagged By | Root Cause | Unified Fix |
|---------|-----------|------------|-------------|
| Routing assumed one audience | UX, Structural, A11y | Root page and 404/403 pages were written in Phase 1 when only the console existed (the comment said so) and were never revisited | Role-aware home (`homeFor`), role-aware 403 (done) |
| Feedback that can lie | UX, Frontend, A11y | Toast owned the "Undone" message but not the outcome | Undo returns its outcome; toast pauses (done) |
| Nothing enforces the "tests first" rule | Prod, Repo, DX | No CI, and local setup was hard to reproduce | CI workflow + `db:up` (done); demo sales seed and dev sign-in still open (R10) |
| Shared-connection concurrency | Perf, Prod | `Promise.all` over a transaction’s `q` | Batched query + guard test (done) |
| Console shell does too much per request | Perf, Structural | Layout builds search from the full `businesses()` report | R1 below |

## All Recommendations (not fixed; listed for a decision)

Severity: **M** medium, **L** low.

| # | Sev | Recommendation | Lens | File(s) | Fix |
|---|-----|---------------|------|---------|-----|
| R1 | M | Every console page runs the full `businesses()` report (price book, tenants, balances, monthly usage, routes) just to fill the top-bar search, and looks up the session twice (`requireActor` then `getSession`). | Perf | `app/console/layout.tsx` | Use a light name/id list for search; return the name from `requireActor` |
| R2 | M | More than one lime primary button on: Provider routing (3× "Apply saving"), System health (Open incident + Retry all jobs), Incident (Post update + Mark as monitoring), Support access (Send request + Go to session), Lead page (Log a call, Prepare for the call, Log call). | Design, UX | those views | Compare with the canvas first; make the secondary ones ghost if the canvas allows |
| R3 | M | Team lists every person with no paging (139 rows, a 9,200px page at 375px). | UX, Perf | `app/app/team/TeamView.tsx` | Page or "show more" after 50 |
| R4 | M | Pipeline board at 375px shows one column and a cut-off second; drag is the main hint. | UX | `app/sales/pipeline/PipelineView.tsx` | Default to Table or Follow-ups under 760px |
| R5 | M | Sign-in redirects drop the page you were going to, so links in emails land on the home page after sign-in. | UX | `proxy.ts`, sign-in actions | Carry a validated same-origin `next` path |
| R6 | M | `/api/health` is allow-listed in `proxy.ts` but no route exists, so there is no uptime-check endpoint. | Prod | `proxy.ts` | Add a route that pings the database, or remove the entry |
| R7 | M | `appUrl()` silently falls back to `http://localhost:3000`; a missing var in production would put localhost links in emails and Stripe returns (wrangler sets it today). | Prod | `shared/config.ts` | Throw in production when unset |
| R8 | M | The price book lives in `platform/admin/console` but billing, business, sales and ai all import it, so the console read model is a hub. `privacy` imports `sales/erase` by deep path. | Structural | `platform/admin/console.ts` | Move the price book to `platform/billing`; export erase from `products/launch/sales` |
| R9 | L | `platform/admin/commands.ts` is 607 lines covering businesses, credits, routing, keys, alerts and incidents. | Structural, Repo | same | Split by area |
| R10 | M | The demo seed has no sales data, and seeded owners and salespeople have unusable passwords, so the business and sales screens can't be checked locally without scripts. | DX | `shared/db/seed.ts` | Seed demo leads/lists; add a dev-only way to sign in as a demo owner and rep |
| R11 | L | The lead stage `<select>` has no visible label (aria-label only); prospect and list checkboxes are 18px (their labels enlarge the target). | A11y | `app/sales/leads/[id]/LeadView.tsx`, `SearchView.tsx`, `ListsView.tsx` | Visible "Stage" label; 24px checkboxes |
| R12 | L | The Playwright end-to-end suite from PR #9 isn't on `main` (`e2e/` missing). | Repo | – | Merge or close PR #9 |
| R13 | L | `npm audit`: 2 moderate (`standardwebhooks` → `@stablelib/ed25519`). | Prod | `package-lock.json` | For the security thread |
| R14 | L | 315 inline `style={{…}}` props across 57 files repeat token hex values (`#111`, `#F8F7F4`, `#D5F500`). | Design, Repo | app/, components/ | Move repeated ones to classes in the design CSS |

---

# Lens Reports

---

## 1. Design Engineer

**Verdict**: APPROVE WITH CHANGES

**Files reviewed**: `styles/proveandlaunch.css`, `styles/sales.css`, `app/globals.css`, `components/ui/*`, the three shells, screenshots of all 80 screens.

**Critical issues**: none.

**Recommendations**: R2 (more than one lime primary on five screens), R14 (inline token values), R4 (board at phone width).

**Design system compliance**: Tokens match `docs/design-handoff.md`. Tailwind is limited to theme and utilities with no preflight, as intended. No restyling found. Fixes in this branch reuse existing classes only (`h1`, `small`, `btn lime`, `panel empty`).

**Visual state coverage**

| Element | Hover | Focus | Active | Disabled | Loading | Empty | Error | Dark mode |
|---|---|---|---|---|---|---|---|---|
| Buttons (`.pc .btn`) | ✓ | ✓ 2px ink outline | ✓ | ✓ | `aria-busy` | – | – | N/A, design is light only |
| Inputs | ✓ | ✓ lime ring | – | ✓ | – | – | ✓ `aria-invalid` border | N/A |
| Tables | ✓ | ✓ region focus | – | – | skeleton rows | ✓ | ✓ ErrorState | N/A |
| Toast | – | ✓ now pauses | – | – | – | – | ✓ error text | N/A |
| Modal / drawer | – | ✓ trap + restore | – | ✓ busy | – | – | ✓ inline | N/A |

**Verdict details**: Token fidelity PASS · State coverage PASS · Dark mode N/A (not in the design) · Animation PASS (all under `.pc`, reduced-motion handled at `proveandlaunch.css:741`) · Consistency CONCERNS (R2).

---

## 2. UX Engineer

**Verdict**: APPROVE WITH CHANGES

**User journey map**

| Step | Before | After |
|---|---|---|
| Owner or rep opens the bare domain | FAIL: staff console 403 | OK: own workspace |
| Business user follows a dead link | FAIL: 404 → "Go to the overview" → console 403 | OK: "Go to your home page" |
| Staff opens a business URL (`/app`) | WARN: told they're a business user | OK: own copy and "Go to businesses" |
| Any destructive console action → Undo fails | FAIL: says "Undone" | OK: shows the error |
| Undo with keyboard | WARN: 8s, no pause | OK: pauses on focus |
| Sign in from an email deep link | WARN: lands on home (R5) | unchanged |
| Rep on phone opens pipeline | WARN: board cut off (R4) | unchanged |

**Critical issues**: H1, H2, H7 (fixed).

**Recommendations**: R3, R4, R5, R2, R10.

**Interaction consistency**: Confirmation dialogs (reason saved in the audit log, type-to-confirm), toasts with Undo, empty states with a "Clear filters" action, and blur-first validation are used the same way across all three apps. No `window.confirm`, and no "OK", "Submit" or "Proceed" labels anywhere.

**Verdict details**: Discoverability PASS · Flow completeness CONCERNS → PASS after H1 · Error recovery PASS · Feedback & status CONCERNS → PASS after H2 · Consistency PASS.

---

## 3. Frontend Engineer

**Verdict**: APPROVE WITH CHANGES

**Critical issues**: H2 (toast/undo outcome).

**Recommendations**: `AuditView.tsx:31` hides an exhaustive-deps warning (the filter object could be memoised instead); `Onboard.tsx:21` sets state in an effect (lint-suppressed).

**Render path analysis**: Pages are server components that pass plain props to one client view each. Client state is local `useState`; `router.refresh()` inside `useTransition` after actions. Toast context value is a stable `useCallback`. No unnecessary global stores. Index keys appear only on static lists (skeletons, uptime bars, read-only tables), which is safe.

**Type safety**: `tsc --noEmit` clean; no `any` or `@ts-ignore`; zod at server action boundaries.

**Verdict details**: Component architecture PASS · State PASS · Types PASS · Rendering PASS · Bundle PASS (the `components/ui` barrel is imported in one place).

---

## 4. Backend Engineer

**Skipped**: the lens covers Rust/Tauri. Server modules were reviewed under lenses 5, 7 and 9.

---

## 5. Structural Engineer

**Verdict**: APPROVE WITH CHANGES

**Dependency map** (module → modules it imports):

```
identity  → (none)
billing   → identity, admin(priceBook)
integrations → admin(openSystemIncident)
admin     → identity, billing, integrations
business  → identity, billing, admin(priceBook), sales(reassignOpenLeads)
sales     → identity, billing, integrations, privacy, admin(priceBook), business(PAYMENT_GRACE_DAYS)
privacy   → identity, admin(raiseAlert), sales/erase
ai        → identity, billing, business, sales, admin(priceBook)
```

All cross-module use is through exported functions (allowed by rule 6), and `tests/architecture/module-boundaries.test.ts` stops SQL from naming another module's schema. Pages run no SQL.

**Boundary crossings**: `admin ↔ billing` and `admin ↔ integrations` are two-way at the module level, both because the price book and alert raising live in admin (R8). `privacy → sales/erase` skips the module index.

**Recommendations**: R8, R9, R1.

**Verdict details**: Dependency direction CONCERNS (R8) · Coupling PASS · Cohesion CONCERNS (R9) · Layer boundaries PASS · Change propagation PASS.

---

## 6. Repo Maintainer

**Verdict**: APPROVE WITH CHANGES

**Convention compliance**

| Convention | Status | Notes |
|---|---|---|
| File placement | PASS | modules / shared / components / app as in `docs/build-plan.md` |
| Naming | PASS | |
| Barrel exports | PASS | modules export through `index.ts`; one deep import (R8) |
| Path aliases | PASS | `@/` throughout |
| No dead code | PASS | `app/page.tsx` Phase 1 comment was stale, now replaced |
| Structured logging | PASS | JSON `console.error` on server paths |
| Lint suppressions | 2 | `AuditView.tsx`, `Onboard.tsx` |
| Docs match the code | FAIL → PASS | `db:up` (H8); `docs/design-handoff.md` still says Phase 2/3 notes come "when those phases start" |

**Recommendations**: R12, R14, refresh the screen list in `docs/design-handoff.md`.

---

## 7. Production Readiness

**Verdict**: APPROVE WITH CHANGES

**Failure mode analysis**

| Scenario | What fails | User impact | Recovery | Handled? |
|---|---|---|---|---|
| Broken test merged | nothing stops it | ships to production | manual revert | Now: CI (H4) |
| pg upgraded to 9 | overlapping queries throw | Team screen errors | – | Now: batched + guard test (H5) |
| Provider slow/down | adapter times out | stored data used | circuit breaker, retries | Yes (`platform/integrations/runtime.ts`) |
| Stripe/Slack/HIBP slow | bounded timeouts (15s/5s/3s) | degraded | | Yes |
| `APP_URL` unset in prod | links point at localhost | broken emails | | No (R7) |
| Uptime monitor | no `/api/health` | can't alert on downtime | | No (R6) |
| Webhook/job failure | logged as JSON | | retry queue | Yes |

**Environment checklist**: Config via env, documented in `.env.example` (now includes `SEED_ADMIN_PASSWORD`). Secrets via `wrangler secret`. Hyperdrive per-request pools. Build verified with `next build`.

---

## 8. DX Engineer

**Verdict**: APPROVE WITH CHANGES

**Developer journey**: Clone → `npm run db:up` failed (fixed). `db:migrate`/`db:seed` needed env exported by hand (now read `.env.local`). Seed gives a super admin only; business and sales screens need scripts to see with data (R10). Tests need a superuser at `TEST_SUPERUSER_URL` (now in the README).

**Error message audit**

| Scenario | Message |
|---|---|
| `db:up` without env | "MIGRATION_DATABASE_URL is not set. Copy .env.example to .env.local and fill it in." |
| `db:up` against a remote host | "… points at <host>. db:up only sets up a database on this machine." |
| Postgres not running | "Couldn’t set up the local database: <reason>. Is Postgres running at <host>?" |

---

## 9. Performance Engineer

**Verdict**: APPROVE WITH CHANGES

**Resource budget**

| Resource | Before | After |
|---|---|---|
| Team screen queries | 1 + N (N = people, in parallel) | 3 |
| Console layout per navigation | ~8 queries incl. monthly usage aggregation | unchanged (R1) |
| Session lookups per console request | 2 | unchanged (R1) |

**Hot path**: every console navigation renders the layout, which rebuilds the business report for search (R1). Audit log is capped at 500 rows and filtered client-side, fine at current volume.

---

## 10. Accessibility Engineer

**Verdict**: APPROVE WITH CHANGES

**Automated result**: axe-core WCAG 2.2 AA on 80 screens × 2 widths found one rule, `scrollable-region-focusable` (serious) on 3 screens, now fixed. No page-level horizontal overflow at 375px on any screen.

**Keyboard walkthrough**

| Step | Expected | Status |
|---|---|---|
| Tab from top | "Skip to main content" link | ✓ |
| Open confirm dialog | focus on Cancel, Tab trapped, Escape closes, focus returns | ✓ |
| Open drawer | focus to first field, trap, Escape, restore | ✓ |
| Action toast with Undo | announced (`aria-live`), Undo reachable | ✓ now pauses (H3) |
| Scroll a wide table | region focusable | ✓ after H6 |
| 403 page | `h1` present | ✓ after H7 |

**Recommendations**: R11.

**Verdict details**: Screen reader PASS · Keyboard PASS · Focus PASS · Contrast PASS (axe) · Motion PASS.
