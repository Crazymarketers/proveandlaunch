# Platform

What every product shares: sign-in and roles, businesses, billing and credits, the super admin console, partner
connections, privacy, the problem list and the AI layer. Each product's own modules live in `products/<product>/`
(see [products/README.md](../products/README.md)); this folder must not depend on any of them.

Each folder, here and under `products/<product>/`, is one module of the modular monolith. A module owns one Postgres schema (same name as the folder) and
is the only code that runs SQL on it. Modules talk to each other in two ways only:

1. **Exported functions** that take the caller's `Queryable`, so they run in the caller's transaction and RLS context.
2. **Events** written to the transactional outbox (`shared/events/outbox.ts`) and delivered to registered consumers
   (`shared/events/consume.ts`). Event types live in `shared/events/contracts.ts`.

`tests/architecture/module-boundaries.test.ts` fails the build if a module's SQL names another module's schema.

| Module | Owns schema | What it does |
| --- | --- | --- |
| [identity](identity/README.md) | `identity` | Businesses (tenants), users, sessions, sign-in, MFA, invitations, roles and permissions |
| [admin](admin/README.md) | `admin` | Super admin console: plans and prices, alerts, incidents, support access, platform settings |
| [business](business/README.md) | `business` | Owner screens: sign-up onboarding, team, settings, branding, plan changes |
| [billing](billing/README.md) | `billing` | Stripe (one adapter), credit ledger, invoices, payment standing and receipts |
| [integrations](integrations/README.md) | `integrations` | Every outside provider behind one contract per capability: data, outreach, calling, calendar, email |
| [hiring](../products/run/hiring/README.md) | `hiring` | Run's Hiring pack: role templates, rules engine, candidate record, credential checks, human decisions, fairness |
| [sales](../products/launch/sales/README.md) | `sales` | Prospect search, lists, leads, pipeline, activity, meetings, calls, sequences, setup |
| [ai](ai/README.md) | `ai` | The AI sales assistant: call prep, follow-up drafts, summaries, hot leads |
| [privacy](privacy/README.md) | `privacy` | Shared opt-out list and 30-day deletion requests |
| [research](../products/prove/research/README.md) | `research` | Research models and engines, the shared research layer, results and desired outcomes |
| [marketing](../products/launch/marketing/README.md) | `marketing` | Marketing department: approvals, monthly research budget, notifications |
| [learning](../products/prove/learning/README.md) | `learning` | Closes the loop: real sales and ad results back to research predictions |
| [ads](../products/launch/ads/README.md) | `ads` | Ad drafts from winning research options, launches with tracked links and real results (direct publishing comes with the ads connection) |
| [disclaimer](../products/prove/disclaimer/README.md) | `disclaimer` | Per-person acceptance of the AI simulation disclaimer |
| [agents](../products/run/agents/README.md) | `agents` | Run: hired agents, skills registry, autonomy, policy checks, masking, memory, evidence log, hand-offs |
| [ops](ops/README.md) | `ops` | The problem list behind the automatic bug fixer: errors caught in the app, cleaned and grouped, and the fixer's feed |
| [payments](payments/README.md) | `payments` | A business's own Stripe, for invoicing its customers (never mixed with platform billing) |
| [messaging](../products/messaging/messaging/README.md) | `messaging` | SMS: sending, routes, wallets, resellers, the number book, the HTTP and SMPP APIs |
| [voice](../products/voice/voice/README.md) | `voice` | Calling and the call centre: carriers, numbers, queues, recordings |

## Conventions every module follows

- **Permissions on the server.** Every command calls `assertCan()` (`identity/permissions.ts`) before doing anything.
- **One transaction per command**, opened with `withTenant()`/`withPlatform()`/`withSystem()` (`shared/db/tenant.ts`).
- **Audit in the same transaction** for every sensitive action (`shared/security/audit.ts`).
- **Results, not throws, at the edge.** Commands return `{ ok: true, message, data }` or `{ ok: false, error, field? }`,
  with messages a person can act on. Unexpected errors are logged without personal data and shown as a generic error.
- **No provider names outside the console.** Only `admin` and the console screens may show which provider ran.
- **Tests first.** Each module has a tests folder next to it (`platform/tests/<module>`, `products/<product>/tests/<module>`)
  with isolation and permission tests.
