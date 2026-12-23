# 0008: One folder per product, over a shared platform

Date: 2026-12-23. Status: accepted (owner asked for it, 23 Dec 2026). Builds on the module independence review of
2026-12-20 (front doors, no import loops, F-100 to F-104).

## Context
The owner plans to hire experts who have built research, sales and marketing, AI agent, messaging and voice products
before, and wants each of them to work on and review their product on its own, "without affecting the whole
application", while it all stays one connected app.

## Decision
- The code of each product lives in `products/<product>/`: Prove (`research`, `learning`, `disclaimer`), Launch
  (`sales`, `marketing`, `ads`), Run (`agents`, `hiring`), Messaging (`messaging`), Voice (`voice`). Each product
  folder has its modules, its tests (`tests/<module>`), a README and a CLAUDE.md.
- What every product shares lives in `platform/`: identity, business, billing, payments, admin, integrations, privacy,
  ops, ai. `shared/` keeps the database, security, events and mail helpers.
- It stays one app, one deploy and one database. Schemas, tables and migrations did not change; a module still owns one
  schema and is used through its `index.ts`.
- `.github/CODEOWNERS` gives each product a block of paths (its folder, its screens in `app/` and `components/`, its
  services), so a pull request that touches a product asks that product's reviewer.
- `tests/architecture/product-folders.test.ts` keeps it that way: exactly the five products, each documented and owned,
  each with its own `npm run test:<product>`, and the platform importing no product (4 owed imports, may only shrink).

## Why not
- **Separate repositories or packages per product:** the products share sign-in, roles, credits and one database
  transaction for audit; splitting the repo would turn every shared change into several coordinated releases.
- **Moving screens too:** Next.js needs routes under `app/`. Screens stay there for now and are owned through
  CODEOWNERS; moving their bodies into `products/<product>/screens` with one-line routes is a later step.

## Still owed
- `platform/ai` (the sales assistant and the AI gateway) and `platform/business` still import Launch's sales module.
- Screens and the separately deployed services (`sms/`, `services/`, `engines/`) are owned per product but not yet
  inside the product folders.
- CI runs all tests in one job; a job per product would let a product's checks fail on their own.
