# Prove: Test ideas (research)

Experiments on simulated buyers: evidence, personas, focus groups, the research engines, results and desired outcomes, and the learning loop that checks predictions against real sales.

This folder is the product's own: an expert in this field can build, test and review it here without touching the
other products. It uses the shared platform ([platform/](../../platform/README.md)) for sign-in, roles, billing and
credits, partner connections and the audit log, and talks to other products only through their front doors (`index.ts`)
or events. How the products stay apart: [products/README.md](../README.md).

## Modules

| Module | Postgres schema | Tests |
| --- | --- | --- |
| [research](research/README.md) | `research` | [tests/research](tests/research) |
| [learning](learning/README.md) | `learning` | [`tests/loop`](../../tests/loop) (the loop crosses products) |
| [disclaimer](disclaimer/README.md) | `disclaimer` | [tests/disclaimer](tests/disclaimer) |

Run only this product's tests with `npm run test:prove` (needs the local test database, see `tests/README.md`).

## Screens it owns

Routes stay in `app/` because Next.js needs them there; changes to these go to this product's reviewers
(`.github/CODEOWNERS`).

- [`app/app/research`](../../app/app/research)
- [`app/marketing/research`](../../app/marketing/research)
- [`app/marketing/experiments`](../../app/marketing/experiments)
- [`app/marketing/personas`](../../app/marketing/personas)
- [`app/marketing/playbooks`](../../app/marketing/playbooks)
- [`app/marketing/learning`](../../app/marketing/learning)
- [`app/console/research`](../../app/console/research)
- [`app/console/learning`](../../app/console/learning)
- [`app/api/research`](../../app/api/research)
- [`components/research`](../../components/research)
- [`components/learning`](../../components/learning)

## Services that deploy on their own

- [`engines/`](../../engines/) (research engines, each its own service)

## Rules

Every product follows [`docs/products/shared-rules.md`](../../docs/products/shared-rules.md). This product adds:

- [`docs/products/prove/GUIDELINES.md`](../../docs/products/prove/GUIDELINES.md)
- [`docs/products/ai-layer/GUIDELINES.md`](../../docs/products/ai-layer/GUIDELINES.md)
- [`docs/industry/research/RULES.md`](../../docs/industry/research/RULES.md)
