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
this file only.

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
  fenced and checked for prompt injection (`modules/ai/guard.ts`); AI output is checked before it is shown or sent.
- Webhooks are verified (signature, replay window, size cap) before they are parsed.
- Personal data stays out of logs. The shared opt-out list and the 30-day deletion rule (`modules/privacy`) apply to
  every product.
- Standards: OWASP ASVS L2, OWASP Top 10, OWASP Top 10 for LLM applications, NIST SSDF. Detail in
  `docs/master-build-agent.md` and `docs/STANDARDS.md`.

## 3. Billing

- One credit ledger for the whole platform (`modules/billing/ledger.ts`). A product never keeps its own balance.
- Paid work holds credits first, then settles to the real cost, and returns what was not used.
- Prices come from the price book the super admin publishes (`modules/admin`), never from numbers in the code.
- A business that is read-only after its grace period can see its data but cannot start paid work.
- Stripe runs in test mode until go-live. A business's own Stripe (for invoicing its customers) is a separate
  connection (`modules/payments`) and is never mixed with platform billing.
- Product switches (`tenants.products`: `prove`, `launch`, `run`, plus the `sms` add-on) are checked on the server
  (`modules/identity/entitlements.ts`). A new route needs a `ROUTE_RULES` entry or the tests fail.

## 4. Module boundaries

- One module owns one Postgres schema. A module never reads or writes another module's tables
  (`tests/architecture/module-boundaries.test.ts` enforces this).
- Modules talk through exported functions that take the caller's `Queryable`, or through events on the transactional
  outbox (`shared/events`). Pages and server actions hold no SQL.
- Every outside provider sits behind one contract in `modules/integrations/ports/`, with a mock, a timeout, retries
  and a circuit breaker. Feature code imports `modules/integrations/index.ts` only.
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
