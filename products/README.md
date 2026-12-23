# Products

Prove and Launch is one app with five products. Each product has its own folder here, so an expert in that field can
build, test and review it without touching the others. They still run as one app over one shared platform
([platform/](../platform/README.md)): one sign-in, one credit ledger, one super admin console, one database.

| Product | What a business sees | Folder | Its modules (one Postgres schema each) | Rules |
| --- | --- | --- | --- | --- |
| Prove | Test ideas (research) | [prove/](prove/README.md) | research, learning, disclaimer | [GUIDELINES](../docs/products/prove/GUIDELINES.md) |
| Launch | Sales and marketing | [launch/](launch/README.md) | sales, marketing, ads | [sales](../docs/products/launch/GUIDELINES.md), [marketing](../docs/products/marketing/GUIDELINES.md) |
| Run | AI agents | [run/](run/README.md) | agents, hiring | [GUIDELINES](../docs/products/run/GUIDELINES.md) |
| Messaging | SMS | [messaging/](messaging/README.md) | messaging | [industry rules](../docs/industry/sms/RULES.md), [SMS guidelines](../sms/guidelines/) |
| Voice | Calling and the call centre | [voice/](voice/README.md) | voice | [industry rules](../docs/industry/voice/RULES.md) |

## How the products stay apart

- **Front doors.** Code outside a module uses it only through its `index.ts` (or a second door named in
  `tests/architecture/module-front-doors.test.ts`). Inside a module, its files are its own business.
- **Events for news.** When one product needs to know what happened in another (a research winner reaching sales, a
  sale reaching learning), it listens on the outbox (`shared/events`) instead of calling in.
- **The platform depends on no product.** `platform/` and `shared/` never import `products/`. The few places that still
  do are listed, and may only shrink, in `tests/architecture/product-folders.test.ts`.
- **Its own tables.** A module's SQL names only its own schema (`tests/architecture/module-boundaries.test.ts`).
- **Its own reviewers.** `.github/CODEOWNERS` names who reviews each product's folder, its screens and its services.
- **Its own tests.** Each product's tests sit in `products/<product>/tests` and run alone with `npm run test:<product>`.

## What else belongs to each product

Screens stay in `app/` and `components/` because Next.js needs routes there, and services that deploy on their own stay
in `sms/`, `services/` and `engines/`. Each product's README lists the routes, components and services it owns, and
CODEOWNERS sends their reviews to the same people.
