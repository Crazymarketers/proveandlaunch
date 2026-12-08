# ProveAndLaunch

A multi-tenant sales platform. Start with `CLAUDE.md`, then `docs/build-plan.md`.

```bash
npm run db:up && npm run db:migrate && npm run db:seed   # local Postgres in Docker, reads .env.local
npm test             # unit and integration (vitest)
npm run test:e2e     # Playwright, starts the dev server on :3100
npm run dev          # http://localhost:3100
```

## Deploy on Cloudflare

Next.js runs on Cloudflare Workers through OpenNext, with Supabase Postgres behind Hyperdrive.

```bash
npm run cf:preview   # build and run locally in workerd
npm run cf:deploy:staging      # build and deploy to staging (do this freely)
npm run cf:deploy:production   # production: only with the owner's yes
```

Setup (Hyperdrive, secrets, the Stripe webhook) is in `docs/build-plan.md` under "Hosting on Cloudflare".
