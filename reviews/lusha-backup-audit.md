# Lusha backup contact source: audit (2026-12-03)

Scope: `platform/integrations/adapters/lusha.ts`, the Lusha entry in `catalog.ts` and `terms.ts`, the gap fallback in
`prospects.ts` (`enrichContact`, new `revealPhone`), `findStored`'s `prefer` option, the identity hint passed from
`products/launch/sales/prospects.ts`. Checked against `docs/master-build-agent.md` (ASVS L2, Twelve-Factor, UX) and Rulebook 2, 4, 5.

## Security (ASVS L2)

| Check | Result |
|---|---|
| V8 / Rule 4: provider name never reaches a business or salesperson | Pass. `revealContact` returns no source; test "never tells the business or the salesperson which provider answered". Lusha's terms also forbid naming it as the source. |
| V6 / Rule 5: key stays server-side, encrypted, masked | Pass. Same vault path as Apollo (`catalog.ts` `vaultKey`), set only by the super admin on the console. |
| V7: no secrets or personal data in logs | Pass. Error messages carry the HTTP status only; the job payload carries the contact ref only (the identity hint is never written). Test "never writes the Lusha key or a person's details…". |
| V5: untrusted provider data validated | Pass. zod with caps, control characters and markup stripped, email/phone/domain/LinkedIn patterns; per-person errors (NOT_FOUND, COMPLIANCE_RESTRICTED) and HTTP 451 treated as no match. |
| V5: what we send is clean | Pass. Names stripped and capped; LinkedIn only `https://*.linkedin.com/in/…`; domains validated; names shortened by a people search ("Lo***z") refused, so we never look up the wrong person. |
| Tenant isolation (Rule 1) | Pass. Lusha records stored per business under RLS; test shows another business can't see them and pays for its own lookup. |
| Rule 5 audit log | Unchanged: the reveal already writes `prospect.revealed` in the same transaction. |

## Engineering (Twelve-Factor, Rulebook 4)

| Check | Result |
|---|---|
| One adapter behind the shared contract | Pass. `lushaAdapter` implements `DataProvider`; unsupported operations throw `Unsupported` and are listed in the registry so routing skips Lusha for them. |
| Config in the environment, flag, rollback | Pass. `LUSHA_ADAPTER=live` switches it on (off by default); `LUSHA_CREDIT_CENTS`; both in `.env.example`. |
| Jobs, retries, rate limit, timeout, breaker | Pass. Runs through `runProviderJob` with Lusha's own limits (40/min). 429 waits 1 min, 10 min if the hourly quota is spent, 1 h if the daily one is. 401/402/403 stop calls (`auth`). |
| Fallback | Pass. Next provider on failure, pause, open breaker, or an answer without a verified email; stale stored data when everything is down. |
| Cost and credit tracking | Pass. One lookup-ledger row per provider call that cost us something; the business's credits go only on the row that answered, so billing and the ledger match. Phone reveals use operation `phone`. |
| Cache-first within terms | Pass. Lusha terms recorded (`confirmed: false`, per business, 90-day re-check). A stored record with an email is preferred over a newer one without. |

## UX

No screen changed. The salesperson sees the same reveal result and message whichever provider answered.

## Open items (go-live, not blocking this PR)

1. Lusha's written consent is needed before any business other than the owner's is routed to Lusha (same as Apollo).
2. Subscribe to Lusha's opt-out notifications (`POST /api/subscriptions/opt-out`) and delete matching records within 30 days.
3. Confirm the Lusha API plan's per-minute and daily limits and the real `revealEmail`/`revealPhone` prices (`GET /v3/account/usage`), then set `LUSHA_CREDIT_CENTS` and the limits.
4. The phone reveal button and its price-book entry (`phone_lookup`) come from the Apollo adapter thread; `revealPhone` is ready for it.
5. Lusha's terms bar giving its data to an outside AI system that may train on it. The assistant uses the Anthropic API (no training on API data by default): confirm before go-live.
6. `api.lusha.com` must be allowed in the cloud environment for a live check; a live check needs the person's OK to spend Lusha credits.
