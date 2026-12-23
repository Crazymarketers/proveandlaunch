# Voice: Calling and the call centre

Calling: carriers, numbers, consent and recordings, and the call centre (menus, queues, the agent desk, the dialer, the wallboard). Covers Nigeria, the US and the UK.

This folder is the product's own: an expert in this field can build, test and review it here without touching the
other products. It uses the shared platform ([platform/](../../platform/README.md)) for sign-in, roles, billing and
credits, partner connections and the audit log, and talks to other products only through their front doors (`index.ts`)
or events. How the products stay apart: [products/README.md](../README.md).

## Modules

| Module | Postgres schema | Tests |
| --- | --- | --- |
| [voice](voice/README.md) | `voice` | [tests/voice](tests/voice) |

Run only this product's tests with `npm run test:voice` (needs the local test database, see `tests/README.md`).

## Screens it owns

Routes stay in `app/` because Next.js needs them there; changes to these go to this product's reviewers
(`.github/CODEOWNERS`).

- [`app/console/voice`](../../app/console/voice)
- [`app/api/voice`](../../app/api/voice)
- [`app/api/calls`](../../app/api/calls)
- [`app/sms/voice`](../../app/sms/voice)

## Services that deploy on their own

- [`services/voice`](../../services/voice)

## Rules

Every product follows [`docs/products/shared-rules.md`](../../docs/products/shared-rules.md). This product adds:

- [`docs/industry/voice/RULES.md`](../../docs/industry/voice/RULES.md)
