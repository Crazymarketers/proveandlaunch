# Integrations foundation: audit

Branch `claude/project-thread-4bn6ck`. Checked against `docs/master-build-agent.md` (security standard, engineering standard, UX checklist, Application rules 1–5), `CLAUDE.md` (the rules that block a merge) and `docs/integration-rulebook.md` (sections 2, 4 and 5).

## Security (OWASP ASVS L2)

| Check | Result | Evidence |
|---|---|---|
| Tenant isolation (V4, CLAUDE rule 1) | Pass | Every new tenant table has `tenant_id` and forced RLS with a `tenant_isolation` policy: `tenant_connections`, `external_refs`, `records`, `lookup_ledger`. `webhook_receipts` is platform only. Tests: connections "keeps one business's tokens out of another's reach", store "keeps one business's stored records from another", ledger "keeps each business's ledger to itself", webhooks "won't let one business's webhook address act for another". `tests/db/rls.test.ts` (forced RLS on every table) passes. |
| Server-side permissions (V4, CLAUDE rule 2) | Pass | `assertCan` covers connect and disconnect (`integrations.connect`, owner only), webhook setup (owner), the platform webhook secret (`integrations.manage`) and provider pause (existing). The permission matrix test was extended. |
| Secrets at rest (V6) | Pass | Business OAuth tokens and webhook secrets are AES-256-GCM with a third key (`CONNECTIONS_ENCRYPTION_KEY`), and AAD binds each value to its business and provider: "won't decrypt a token copied into another business's row". Platform webhook secrets use the vault key. Webhook addresses are stored as SHA-256 hashes only. |
| Secrets never reach the browser (CLAUDE rule 4) | Pass | `ConnectionSummary` has no token fields (test "never returns a token in anything a page can receive"). `connections.ts` is `server-only` (test). The webhook routes return a status code only. |
| Provider names hidden from businesses (CLAUDE rule 4) | Pass | Facade return values carry no provider key (test "never puts a provider name in anything it returns"). `usageForTenant` has no provider column. Provider keys appear only in platform-only tables and console functions. |
| Audit in the same transaction (CLAUDE rule 5) | Pass | These actions write audit rows in their own transaction: `integration.connected`, `integration.disconnected`, `integration.connection_expired`, `integration.webhook_set_up` and `integration.webhook_secret_set`. |
| Webhook authenticity (V13, Rulebook 4) | Pass | On our own accounts, an event reaches every business holding that provider record, each with its own claim; a reply that can't be told apart between businesses is recorded, not published (test). |
| Webhook signatures | Pass | HMAC-SHA256 is checked in constant time on the raw body before parsing. The replay window is 300 s. Bodies over 1 MB get 413, and unknown providers or addresses get 404. Each event is claimed once (a repeat returns `duplicate`). Tests cover tampered, missing, wrong and stale signatures, and duplicates. |
| Untrusted provider data (V5, Rulebook 5) | Pass | `models.ts` normalises every live record: it strips markup and control characters, caps lengths, and refuses records that don't fit. Test: "rejects provider data that fails the model, and strips markup from text". |
| Logging without secrets or personal data (Rulebook 4) | Pass | Job payloads carry ids only (test checks that no `@` appears). Webhook refusals log the provider and a reason, never the body. The existing `clean()` redaction still applies to call-log errors. |
| Personal data encrypted at rest (Rulebook 2) | Partial | Stored contact emails and phones in `integrations.records.data` are protected by tenant RLS and Supabase disk encryption, the same as `sales.contacts`. They are not field-encrypted. Recorded as a go-live decision. |
| Opt-out list honoured (Rulebook 2) | Pass | `upsertProspect`, `addToSequence`, `startCall` and `sendText` refuse opted-out people before any provider call (tests), so someone who opts out after being pushed is never enrolled. An unsubscribe webhook adds the person to the opt-out list by email or phone (a texted STOP counts), even when we can't match them. Deletion requests erase `integrations.records` and the provider links for that person, so later events about them are ignored (tests). |

## Engineering (Twelve-Factor, Application rules)

| Check | Result | Evidence |
|---|---|---|
| Ports and adapters (Rule 2) | Pass | Four contracts live in `ports/`, and one adapter per provider is registered in `catalog.ts`. A boundary test fails if anything outside `platform/integrations` imports an adapter, the registry, tokens or the runtime. |
| Modules don't read each other's tables (Rule 1, CLAUDE rule 6) | Pass | The `module-boundaries` test passes. Integrations uses privacy only through `isOptedOut`, `recordOptOut` and `hashSubject`, and privacy uses integrations only through `eraseSubjects`. |
| Token refresh | Pass | Only a refresh the provider refuses moves an account to "needs reconnect"; a timeout or outage fails the call with a retryable error and leaves it connected (test). |
| Jobs, limits, timeouts, breaker (Rule 2, Rulebook 4) | Pass | Every live call goes through `runProviderJob`, with limits per adapter from the registry. Tests: jobs (limits, backoff, timeout, queued retry) and breaker (trip, fallback, store fallback, one incident per trip, cool-down, pause, per-provider, unsupported not counted). |
| Cache-first (Rule 3) | Pass | `enrichContact` and `enrichCompany` read the store first and charge the same credits for a store hit. Freshness comes from each source's terms (90 days for contacts, 30 for company details). Data served from the store carries its real retrieved and verified dates. Nothing is stored for providers whose terms don't allow it. |
| Credit ledger | Pass | Each billable lookup writes one row with the charge billing actually made, so a hidden (suppressed or opted-out) person shows 0 in both (test). |
| Config in env (Twelve-Factor III) | Pass | `CONNECTIONS_ENCRYPTION_KEY` is listed in `.env.example`. Provider flags (`APOLLO_ADAPTER`) are unchanged. |
| Events for loose coupling | Pass | New events: `integration.connected`, `integration.disconnected`, `integration.connection_expired`, `call.completed` and `prospect.unsubscribed` (no personal data). |

## UX checklist

No screen changed (`git diff` touches no files under `app/` other than the two new webhook API routes). The Integrations screen already shows status, credit balance, last sync, recent errors, rotate key and pause/resume, and it now reflects any registered provider (test `console-providers.test.ts`). The business "connect your account" screen isn't on the canvas, so it isn't built.

## Owed before go-live (not blockers for this merge)

1. Apply migration `0018_integrations_foundation.sql` in Supabase, and add the Worker secret `CONNECTIONS_ENCRYPTION_KEY` (32 random bytes, base64).
2. Decide whether stored contact details need field-level encryption (see "Partial" above).
3. After applying 0018, send one signed test webhook to confirm `claim_webhook` can write receipts under Supabase's roles.
4. Draw the business connect-account screen and the super admin webhook-secret field on the canvas before they are built.

## Final review

An independent review of the whole branch found no critical issues and seven important ones. All seven are fixed, each with a test that failed first; the suite is 489/489. The minor findings are listed in the pull request for later.
