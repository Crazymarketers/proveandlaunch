# ProveAndLaunch

A multi-tenant sales platform for businesses that already have revenue. Super admins run the platform from a console;
each business's owner manages their team, billing and setup; salespeople find prospects and work their pipeline; the
Marketing department runs AI research and approves what goes out; and a learning loop checks research predictions
against real sales results.

Start with `CLAUDE.md` (the rules that block a merge), then [docs/architecture.md](docs/architecture.md).

## Run it locally

```bash
cp .env.example .env.local   # fill in the keys; SEED_ADMIN_PASSWORD is the demo super admin's password
npm run db:start             # optional: local Postgres 16 in Docker on 127.0.0.1:54329
npm run db:up && npm run db:migrate && npm run db:seed
npm test                     # needs a local Postgres superuser at TEST_SUPERUSER_URL (default localhost:54329)
npm run test:e2e             # Playwright smoke tests (desktop and phone); E2E_BASE_URL=… to run against staging
npm run dev
```

`db:up` needs a Postgres already running on this machine (Docker, Homebrew or a package). It connects as `LOCAL_SUPERUSER_URL` (default `postgres://postgres@<host from MIGRATION_DATABASE_URL>/postgres`) and refuses any other host.

Other checks: `npm run lint` and `npm run typecheck`. The research engine services run separately (`npm run engines:up`, see `engines/README.md`).

## Deploy on Cloudflare

Next.js runs on Cloudflare Workers through OpenNext, with Supabase Postgres behind Hyperdrive.

```bash
npm run cf:preview   # build and run locally in workerd
npm run cf:deploy    # build and deploy production (main auto-deploys through Workers Builds)
npm run cf:deploy:staging   # build and deploy the separate staging Worker (proveandlaunch-staging)
```

Setup (Hyperdrive, secrets, the Stripe webhook) is in `docs/build-plan.md` under "Hosting on Cloudflare".

## Where things are

| Path | What lives there | Docs |
| --- | --- | --- |
| `app/` | Routes: `/console` (super admin), `/app` (owner), `/sales`, `/marketing`, sign-in flows, `api/` | [app/README.md](app/README.md) |
| `components/` | Shared React components in the existing design system | [components/README.md](components/README.md) |
| `products/` | One folder per product (Prove, Launch, Run, Messaging, Voice): its modules, tests and README | [products/README.md](products/README.md) |
| `platform/` | What every product shares: sign-in, roles, billing, the console, partner connections, privacy, ops, AI | [platform/README.md](platform/README.md) and one README per module |
| `shared/` | Database access (RLS), events, security, mail, formatting | [shared/README.md](shared/README.md) |
| `engines/` | Research engine services (Python) | [engines/README.md](engines/README.md) |
| `tests/` | Vitest suites against a real Postgres | [tests/README.md](tests/README.md) |
| `docs/` | Architecture, build plan, design hand-off, screen notes, audits, go-live rulebook | [docs/architecture.md](docs/architecture.md) |

## Documentation conventions

- Every module has a README: purpose, public surface, the tables it owns, the events it publishes and consumes, and who may use it.
- Every source file starts with a header comment saying what it is for. Page files name their route and the permission checked on the server.
- Every exported function, type and constant has a TSDoc comment.
- When you change behaviour, update the comment and the module README in the same pull request.

## Security

The standard is OWASP ASVS Level 2. Tenant isolation is enforced in Postgres (row-level security with a signed request
context), permissions are checked on the server only, every sensitive action is audited in the same transaction, and
secrets come from environment variables and never enter the repository. See the security section of
[docs/architecture.md](docs/architecture.md) and the audits in `docs/`.
