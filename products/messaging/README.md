# Messaging: SMS

SMS for businesses, departments and resellers: sending, sender IDs, routes and failover partners, wallets and allowances, the number book (every number that delivered or didn't), reports, and the HTTP and SMPP APIs.

This folder is the product's own: an expert in this field can build, test and review it here without touching the
other products. It uses the shared platform ([platform/](../../platform/README.md)) for sign-in, roles, billing and
credits, partner connections and the audit log, and talks to other products only through their front doors (`index.ts`)
or events. How the products stay apart: [products/README.md](../README.md).

## Modules

| Module | Postgres schema | Tests |
| --- | --- | --- |
| [messaging](messaging/README.md) | `messaging` | [tests/messaging](tests/messaging) |

Run only this product's tests with `npm run test:messaging` (needs the local test database, see `tests/README.md`).

## Screens it owns

Routes stay in `app/` because Next.js needs them there; changes to these go to this product's reviewers
(`.github/CODEOWNERS`).

- [`app/sms`](../../app/sms)
- [`app/console/sms`](../../app/console/sms)
- [`app/api/sms`](../../app/api/sms)
- [`app/api/ussd`](../../app/api/ussd)
- [`app/developers/sms-api`](../../app/developers/sms-api)
- [`components/sms`](../../components/sms)

## Services that deploy on their own

- [`sms/`](../../sms/) (the SMS gateway: SMPP server and HTTP API)

## Rules

Every product follows [`docs/products/shared-rules.md`](../../docs/products/shared-rules.md). This product adds:

- [`docs/industry/sms/RULES.md`](../../docs/industry/sms/RULES.md)
- [`sms/guidelines/`](../../sms/guidelines/)
