# Run: AI agents

AI agents that do work for a business: hiring them, their skills and autonomy, approvals, the evidence log, specialists and packs such as Hiring.

This folder is the product's own: an expert in this field can build, test and review it here without touching the
other products. It uses the shared platform ([platform/](../../platform/README.md)) for sign-in, roles, billing and
credits, partner connections and the audit log, and talks to other products only through their front doors (`index.ts`)
or events. How the products stay apart: [products/README.md](../README.md).

## Modules

| Module | Postgres schema | Tests |
| --- | --- | --- |
| [agents](agents/README.md) | `agents` | [tests/agents](tests/agents) |
| [hiring](hiring/README.md) | `hiring` | [tests/hiring](tests/hiring) |

Run only this product's tests with `npm run test:run` (needs the local test database, see `tests/README.md`).

## Screens it owns

Routes stay in `app/` because Next.js needs them there; changes to these go to this product's reviewers
(`.github/CODEOWNERS`).

- [`app/app/agents`](../../app/app/agents)
- [`app/app/approvals`](../../app/app/approvals)
- [`app/app/specialist`](../../app/app/specialist)
- [`app/app/today`](../../app/app/today)
- [`app/app/results`](../../app/app/results)

## Services that deploy on their own

- [`services/agents-orchestrator`](../../services/agents-orchestrator)
- [`services/assistant`](../../services/assistant)

## Rules

Every product follows [`docs/products/shared-rules.md`](../../docs/products/shared-rules.md). This product adds:

- [`docs/products/run/GUIDELINES.md`](../../docs/products/run/GUIDELINES.md)
- [`docs/products/ai-layer/GUIDELINES.md`](../../docs/products/ai-layer/GUIDELINES.md)
