# integrations

Every outside provider lives here, behind one contract per capability. Feature code imports from `index.ts` only and
gets our own data back: never a provider name, key or token.

## Contracts (`ports/`)

| Port | Operations | Adapters |
| --- | --- | --- |
| `data` | company search, people at a company, contact reveals, signals | Apollo, Lusha, Treg, TheirStack, demo |
| `outreach` | list sequences, enrol, pause, resume, remove, activity | Saleshandy (the business's own account), demo |
| `calling` | calls, numbers, texts, recordings, 10DLC registration | Telnyx (platform account), RingCentral (rep's own line), demo |
| `calendar` | free/busy, book, move, cancel, watch | Google, Microsoft 365 (each person's own calendar), demo |
| `credentials` | provider registry lookup, exclusion list check | NPI registry, OIG exclusion list, SAM.gov exclusions (free government data; `credentials.ts` asks every list), demo |
| `voice_broadcast` | place a recorded or read-out call, read how it went | demo only so far (`voice-broadcast.ts` facade; the outcome of a demo call comes from the number's last digit). A real adapter must treat read-out text as plain text, never markup (S-302) |
| `bulk_email` | send one newsletter email with one-click unsubscribe | demo only so far (`bulk-email.ts` facade; addresses with "+fail" are refused). A real adapter must encode the subject and From name, never pass them raw into headers (S-309) |
| `bills` | check a meter or smartcard, buy airtime/data/electricity/TV, check an order | demo only so far (`bills.ts` facade; account endings 0000 refused, 1111 pending, 2222 unclear, 9999 unknown). No failover: an order is pinned to one provider and bought in one call. A real adapter must answer a repeated ref with the existing order, not a refusal (S-317) |
| `ussd` | read a partner's request for one step of a dial (after checking it came from that partner), write our answer in its format | demo only so far (`ussd.ts`: `ussdPartner` finds the switched-on adapter named in `/api/ussd/<partner>`; the demo answers only outside production and needs `USSD_WEBHOOK_KEY` in `x-ussd-key`). The partner calls us, so there is no outgoing call or failover. A real adapter must check a signature with a timestamp, or an IP allowlist plus key (S-330) |

Platform email (Resend) sits behind `mail.ts` and is never used for outreach.

## How a call runs

`call.ts` `invoke()` picks providers in the routing order the super admin set (`routing.ts`, `integrations.route_for`).
Routing has two levels (migration 0076): the platform default (`integrations.default_routing`, one row) and each
business's own choices (`integrations.routing`, only what differs). `route_for` reads business, then platform default,
then the built-in default; `effectiveRoute()` is the same rule for screens. Calls and texts stay a per-business choice.
Then `runtime.ts` runs each attempt as a job with a deadline, retries with backoff, a rate limit and a circuit breaker.
AI model calls use the same runtime through `llm.ts` (`runModelCall`), with longer limits for a model answer
(`MODEL_LIMITS`); `platform/ai/gateway.ts` is their only caller.
If every provider fails it falls back to stored data (`store.ts`, only where the provider's terms allow keeping it,
`terms.ts`), then to the demo adapter. Every call is recorded in the cost ledger (`ledger.ts`, `call-ledger.ts`).

## Other files

`catalog.ts` (adapter registry and switch flags), `registry.ts` (provider/key/routing tables), `connections.ts` and
`user-connections.ts` (a business's or a person's own OAuth accounts, tokens encrypted), `oauth.ts` (PKCE),
`platform-oauth.ts` + `adapters/platform-sign-in.ts` ("Sign in with <partner>" on the console for the platform's own
Resend, Telnyx and, once approved, Apollo account: tokens in `platform_connections`, vault-encrypted, used ahead of a pasted key),
`company-mail.ts` + `adapters/company-mail.ts` (a business's company Google Workspace or Microsoft 365, connected once by an
admin, so each person without their own mailbox sends from their own work address; no token stored, see `company_mail`),
`webhooks.ts` and `user-webhooks.ts` (verify, de-duplicate, handle), `prospects.ts` (what sales calls), `telephony.ts`,
`numbers.ts`, `texting.ts`, `dnc.ts`, `ringcentral.ts`, `calendar.ts`, `slots.ts`, `outreach.ts`, `outreach-poll.ts`,
`live.ts` (console health), `models.ts`, `profile-search.ts`, `errors.ts`,
`assistant-tools.ts` (the personal assistant's tools from the blueprint: licence, pinned version, where each one runs and a
free check of its vendor key or service health; no adapter yet, so nothing calls them for real work; local services in
`services/assistant/`).

## Tables (`integrations` schema)

Providers and keys (`providers`, `provider_keys`, `vault_secrets`, `provider_state`, `routing`, `default_routing`), jobs and logs (`jobs`,
`provider_calls`, `lookup_ledger`, `query_cache`, `records`, `external_refs`, `webhook_receipts`), connections
(`tenant_connections`, `user_connections`, `platform_connections`, `company_mail`, `agent_credentials`, `calendar_channels`), calling (`calls`,
`call_recordings`, `phone_numbers`, `phone_requests`, `telephony_accounts`, `texts`, `texting_registrations`,
`ringcentral_*`, `national_dnc`, `dnc_imports`), outreach (`outreach_enrolments`, `outreach_platform_access`) and
platform email (`mail_messages`, `mail_events`).

## Events

Publishes call, text, email, sequence and connection events (`call.*`, `text.*`, `email.*`, `sequence.*`,
`phone_number.*`, `texting.registration_changed`, `prospect.unsubscribed`, `integration.*`). Consumes none.

## Rules

- Keys are only ever shown as prefix + last four, and only in the super admin console. Secrets stay in the vault.
- Business and personal tokens are encrypted with keys bound to the business and provider (`shared/security/crypto.ts`).
- Webhooks are verified (HMAC, Ed25519 or a constant-time token) and size-capped before they are parsed.

Tests: `platform/tests/integrations/`.
