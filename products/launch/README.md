# Launch: Sales and marketing

Prospecting, leads, pipeline, calls and texts from the sales screens, sequences, the inbox, and the Marketing department: approvals, budget, campaigns and ads.

This folder is the product's own: an expert in this field can build, test and review it here without touching the
other products. It uses the shared platform ([platform/](../../platform/README.md)) for sign-in, roles, billing and
credits, partner connections and the audit log, and talks to other products only through their front doors (`index.ts`)
or events. How the products stay apart: [products/README.md](../README.md).

## Modules

| Module | Postgres schema | Tests |
| --- | --- | --- |
| [sales](sales/README.md) | `sales` | [tests/sales](tests/sales) |
| [marketing](marketing/README.md) | `marketing` | [tests/marketing](tests/marketing) |
| [ads](ads/README.md) | `ads` | [tests/ads](tests/ads) |

Run only this product's tests with `npm run test:launch` (needs the local test database, see `tests/README.md`).

## Screens it owns

Routes stay in `app/` because Next.js needs them there; changes to these go to this product's reviewers
(`.github/CODEOWNERS`).

- [`app/sales`](../../app/sales)
- [`app/app/sales`](../../app/app/sales)
- [`app/marketing`](../../app/marketing)
- [`app/sms/campaigns`](../../app/sms/campaigns)
- [`components/sales`](../../components/sales)
- [`components/marketing`](../../components/marketing)

## Services that deploy on their own

- None of its own; it uses the platform's partner connections.

## Rules

Every product follows [`docs/products/shared-rules.md`](../../docs/products/shared-rules.md). This product adds:

- [`docs/products/launch/GUIDELINES.md`](../../docs/products/launch/GUIDELINES.md)
- [`docs/products/marketing/GUIDELINES.md`](../../docs/products/marketing/GUIDELINES.md)
- [`docs/industry/sales/RULES.md`](../../docs/industry/sales/RULES.md)
- [`docs/industry/marketing/RULES.md`](../../docs/industry/marketing/RULES.md)
