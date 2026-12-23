# Treg adapter: go-live checklist and audit (2026-12-03)

Treg (treg.to) is a data marketplace. Each "routed" tool sends our question to the cheapest of many underlying vendors that can answer it (about 35 for a work email, 24 for a phone, 33 for company details). It is built here as:

- the **last contact source** on the new default route `Apollo → Lusha → treg` (emails and phones, only after Apollo and Lusha both miss or are down),
- the **filler for company details** Apollo leaves out (head count, city, founded year, website),
- **research** for later workspaces (company news, LinkedIn company posts, Google search trends), server-side only, with no screen yet.

Shipped switched off (`TREG_ADAPTER=off`). No live Treg call has been made; every test uses recorded responses.

## Rulebook go-live checklist (section 7)

| Item | Status | Notes |
|---|---|---|
| Terms reviewed; caching and resale rights confirmed in writing | ✗ Not met | treg.to/terms (2026-11-20) allows calling the hosted API from our own product, but section 05 says each underlying vendor's own resale, redistribution and storage limits still apply. Those vendors are not reviewed. `terms.ts` has `treg: confirmed: false`, per business only, 90-day re-check, never shared. Apollo and Lusha are excluded from every Treg call (`X-Treg-Route-Exclude`). |
| Entry added to the integration register | ✓ | Treg row in `docs/integration-rulebook.md`. |
| Adapter built behind the shared contract | ✓ | `platform/integrations/adapters/treg.ts`, registered in `catalog.ts` behind `TREG_ADAPTER`. New optional `fillCompany` and `research` methods on `DataProvider`. |
| Data normalized; source and dates stored | ✓ | Contacts go through `normaliseContact` with source `treg` and retrieved/verified dates. Company details are merged into the company record, which keeps its own source and dates. Treg's raw vendor payload is never stored. Gap: the vendor Treg used (`X-Treg-Served-By`) isn't stored, so a vendor-specific deletion request can't be matched to records yet. |
| Cache-first logic added | ✓ | Same store-first path as Apollo and Lusha (90-day contact reuse, per business). Company details are filled once; the record is reused after that. |
| Retries, rate limits, timeouts and circuit breaker | ✓ | Job runtime: 60 a minute, 20 s timeout (Treg polls slow vendors for up to 60 s), 2 attempts, breaker after 5 failures. Each call carries an `Idempotency-Key`, so a retry after a timeout gets Treg's stored answer and is not billed twice. Every call has a dollar ceiling (`X-Treg-Route-Max-Cost`: email $0.25, phone $0.35, company $0.10, research $0.05; env overrides clamped to $0.01–$1). 429s honour `retry_after_s` / `Retry-After`. |
| Keys in vault; least privilege; rotation scheduled | Partly | The key is pasted on the console (`/console/integrations/treg`), stored encrypted, shown masked. Owed: create a dedicated Treg team API key for production (not a personal sign-in token), set its spend cap in Treg, and set a rotation date. |
| Opt-out, deletion and suppression list connected | Partly | Our shared opt-out list and 30-day deletion cover Treg records like any other source. Treg answers 451 for people on its own opt-out list; we treat that as no answer, at no cost. Owed: a way to pass our deletion requests to the vendors Treg used (needs the served-by vendor stored, above). |
| Call, text and email compliance | Partly | Treg gives no do-not-call status, so its numbers come back with `dnc: false`; the DNC registry and suppression checks must run before dialing (rulebook section 3). Emails are only "verified" when Treg's mailbox check says valid and the address is at the company's domain. |
| Usage and credit tracking per tenant tested | ✓ | Every Treg call that cost us something writes a lookup-ledger row in the business's transaction: `lookup`, `phone`, `enrichCompany` (credits 0) and `research` (credits 0, subject stored as a hash). Our cost is `X-Treg-Cost-Micro` rounded up to whole cents. The business is charged once per reveal, on the row of the provider that answered. |
| Tenant isolation and permission tests passing | ✓ | 579 of 579 tests pass, including the RLS, permission and ledger suites. New tests check another business never sees Treg ledger rows or stored records. |
| Monitoring and alerts live | Partly | Treg shows on the console's integration health like other live providers (calls, errors, breaker). The balance needs `TREG_ORG` set to the Treg team slug. Owed: a low-balance alert (prepaid; an empty balance stops calls with a 402, which opens the breaker). |
| Super admin sign-off | ✗ | Pending. |

## Security audit (ASVS L2)

- The Treg token is read from the vault per call and sent only in `X-Treg-Token`, never in `Authorization` (Treg relays that header to vendors). Error messages are written by us, never copied from Treg's body, so a token or a person's details can't reach the call log (tested).
- Only `https://treg.to` is called. The pending-phone call id must be 32 hex characters or a short number before it goes into a path; the org slug is validated and encoded.
- Everything Treg returns is untrusted: validated with zod, markup and control characters stripped, lengths capped, links kept only if http(s). Research text must still be treated as untrusted input when an AI feature reads it later (prompt-injection guard).
- Provider names (Treg and its vendors) never leave the integrations module. A sales reveal and a company page never mention them (tested).

## Engineering audit (Twelve-Factor)

- Config in env (`TREG_ADAPTER`, `TREG_ORG`, `TREG_EXCLUDE`, `TREG_MAX_COST_*`), documented in `.env.example`. The flag is the rollback.
- Migration `0021_treg_route.sql` only changes the default contact route in `integrations.route_for`; businesses with a saved route keep it.
- Module boundaries kept: sales code didn't change; Treg sits behind the integrations facade.

## UX audit

- No new screens. The routing screen's contact options gain "Apollo → Lusha → treg" (super admin only), and the partner list shows treg as "Backup" for businesses on that route.
- Default-route figures on the console move from 61% to 62% margin (cost per lead $0.153 vs $0.156) because the estimate for the new route is used. These are estimates until Treg is live.

## Live check (2026-12-03, with Ajibola's OK; total spend $0.0124)

Three calls through Treg with Apollo and Lusha excluded, on public subjects:
- `treg.companies.enrich` {domain: stripe.com}: hit, $0.0009. Head count came as "10001+" and the location had no commas ("South San Francisco United States"); the adapter now drops a trailing country name. No founded year from this vendor.
- `treg.companies.news` {domain: stripe.com, limit 3}: hit, $0.0065. Dates are in `published_date`; the adapter now reads it. Articles carry full text, which we don't keep.
- `treg.people.email.find` {full_name, domain} with Verify and Domain-Match strict: hit, $0.00495 including the mailbox check. `_treg.verification.verdict` is "valid" and `_treg.domain_match` is true, as the adapter expects.

Still not confirmed: the shape of `GET /calls/{id}/result` for a finished async phone lookup, the `/orgs/{org}/balance` field name, and `X-Treg-Meta` tagging.
