# Autopilot progress

## Waiting on the owner
- [ ] Run `! npx wrangler login` in Claude Code (needed to create the staging Hyperdrive config and deploy staging).
- [ ] Create a new Supabase project named `proveandlaunch-staging` (free plan, US West, same region as production) and tell Claude when it's ready. Claude will need its database connection string; paste it into `.env.staging.local` yourself, or share it when asked. Claude never prints it.

## Standing rules (owner, 2026-12-07)
- Ask before anything that costs money or can't be undone.
- Never deploy to production without the owner's yes. Staging deploys are free to do.
- Hosting is Cloudflare (OpenNext + Hyperdrive), not Vercel: read every Vercel step in the docs as the wrangler equivalent.
- Provider keys: created in the owner's Chrome with Claude in Chrome, pasted into staging Super admin > Integrations, checked until green. Only the status goes in docs/key-registry.csv.

## Decisions (owner approved, 2026-12-07)
1. The four stale doc edits (master-build-agent, build-plan, design-brief, integration-rulebook) are restored to the committed versions.
2. Keep the existing design (tokens, fonts, components); change only the frame (top bar, left rail, spaces).
3. Extended roles (co-admin, research, marketing, sales manager, sales rep, front desk, specialist) land as one change with permission tests, before the frame.
4. One branch and PR per task, merged once all tests pass and it's on staging.
5. Mac notifications are fine. Email the owner only via Resend once it's green. Gmail is read-only, for provider codes only.

## Step 0: Setup (branch `chore/autopilot-setup`)
Plan: make the local loop and staging deploy reproducible before any feature work.
- [x] Restored the four stale docs to HEAD (owner's copies backed up outside the repo).
- [x] `npm run db:up`: local Postgres 16 in Docker on 127.0.0.1:54329 (volume `proveandlaunch-pg-data`), bootstraps `proveandlaunch_dev` and both roles. `db:migrate`, `db:seed` and `db:up` read `.env.local`.
- [x] `.env.local` generated with fresh random local keys (git-ignored, mode 600).
- [x] Dev server on port 3100 (3000 is taken by the local MiroFish engine container).
- [x] Playwright + pixelmatch installed; `npm run test:e2e` with desktop (1280) and phone (375) projects; smoke tests for sign-in, signed-out redirect and phone-width overflow.
- [x] Vitest limited to `tests/**/*.test.ts` so it never picks up Playwright specs.
- [x] `wrangler.jsonc` `env.staging`: separate Worker `proveandlaunch-staging`, own Hyperdrive (id pending), own cron and vars (`APP_ENV=staging`).
- [x] Deploy scripts split: `cf:deploy:staging` and `cf:deploy:production` (the old `cf:deploy` went straight to production).
- [x] Key registry: Vercel row replaced by Cloudflare; Supabase row points at the staging project.
- [ ] Staging Hyperdrive + secrets + first deploy (blocked on wrangler login and the Supabase project).

Verified: typecheck, lint, 323 vitest tests, 6 Playwright smoke tests.

Found while setting up (feeds later tasks):
- Only Apollo has a live adapter, so the Integrations "check" works for Apollo only. Tasks 7–8 add a key check per provider so the Chrome key flow can turn each one green.
- The vault reference path hardcodes `/production/` (modules/admin/commands.ts setProviderKey); it should use APP_ENV. Logged as F-001.
- Seeded business users have unusable passwords and the super admin must enrol MFA at first sign-in, so role-by-role Playwright journeys need an e2e seed with known TOTP secrets (comes with the roles task).

## Task list
**A. Foundation and redesign**
- [x] 1. Rename MiroFish → Prove and Launch in user-facing text (already done in code; a guard test lands with task 2).
- [ ] 2. Extended roles + permission tests (decision 3), then the steady frame with spaces.
- [ ] 3. Product entitlements checked on the server.
- [ ] 4. Super admin gaps.
- [ ] 5. Business level gaps.
- [ ] 6. Sales: Floor, Pipeline, Inbox, Meetings, Sequences, Setup.

**B. Integrations**
- [ ] 7. Foundation: contracts, adapter registry, vault, job queue (Cloudflare Queues + cron), circuit breakers, webhooks, credit ledger, per-provider key check.
- [ ] 8. Apollo, Lusha, TheirStack, Treg.
- [ ] 9. Saleshandy.
- [ ] 10. Voice engine, Telnyx, RingCentral.
- [ ] 11. Google and Microsoft calendars; Stripe; Resend.

**C. Research**: 12–14. **D. Agents**: 15–21. **E. Quality**: 22–25. (See AUTOPILOT.md.)
