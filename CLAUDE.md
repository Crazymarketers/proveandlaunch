# ProveAndLaunch

ProveAndLaunch is a multi-tenant sales platform for businesses that already have revenue. It is built in this order: **super admin → business → sales**. Research, ads, the Marketing department workspace and the learning loop come later, so build every part so those can plug in without rework.

Read these before changing anything:

- `docs/master-build-agent.md`: the rules. Scope, roles, the security standard (OWASP ASVS L2), the engineering standard (Twelve-Factor) and the UX checklist.
- `docs/design-handoff.md`: the design system and the screen list. Keep the existing design exactly.
- `docs/build-plan.md`: the folder structure, database schema, events and task list.
- `docs/screens/`: one note per designed screen, plus the exact design source files.
- `docs/integration-rulebook.md`: the go-live checklist for every integration. Not needed until launch.
- `docs/product-build-plan.md` and `docs/design-brief.md`: the long-term product. These are background only.
- `products/` and `platform/`: the code, one folder per product (Prove, Launch, Run, Messaging, Voice) over a shared
  platform. See `products/README.md` and `docs/decisions/0008-one-folder-per-product.md`.
- `docs/products/`: one folder per product (Prove, Launch, Marketing, Run) with its rules, checks and history, plus
  `shared-rules.md` for rules every product follows. Each product's code folders have a `CLAUDE.md` that loads them.

## Rules that block a merge

1. **Tenant isolation:** every tenant table has `tenant_id` and Postgres row-level security. The app connects as `proveandlaunch_app`, which is not a superuser, does not own the tables and cannot bypass RLS. Every query runs inside `withTenant()` or `withPlatform()` from `shared/db/tenant.ts`.
2. **Permissions are checked on the server** with `assertCan()` from `platform/identity/permissions.ts`. Never rely on the UI hiding something.
3. **Nobody changes their own role.** Only owners assign business roles (co-admins for sales and research, marketing lead and member, research, sales manager, sales, front desk), and only the super admin assigns owners. Nobody decides their own marketing approval. See `docs/decisions/0001-extended-roles.md`.
4. **Provider names are never shown** to businesses or salespeople, only in the super admin console. Keys never leave the server and are only ever shown masked.
5. **Every sensitive action writes to the audit log** (`shared/security/audit.ts`) inside the same transaction.
6. **Modules never read another module's tables.** They talk through events (`shared/events`) or a module's exported functions.
7. **Tests first.** Tenant isolation and permission tests must pass before any feature merges.
8. **Every screen has all five states:** empty, loading, error, success and permission denied. It should also have one primary action, AA contrast, keyboard access and work at phone width.

## Commands

```bash
npm run db:up        # create the database and roles on a local Postgres you run (reads .env.local)
npm run db:migrate   # apply shared/db/migrations/*.sql
npm run db:seed      # demo data (fictional)
npm test             # vitest: RLS, permissions, auth, audit
npm run dev
```

Environment variables are listed in `.env.example`. Secrets never go in the repo.

## Shared product rules

Design, security, billing, module boundaries, code documentation (every file, export and non-obvious line explains
why), the checks every change must pass, development standards, accountability, code and database optimisation, the
learning loop (problems found and fixed before a client complains) and data safety (nothing lost, backups to go back to):

@docs/products/shared-rules.md
