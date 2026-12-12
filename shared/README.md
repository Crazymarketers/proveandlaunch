# shared

Cross-cutting infrastructure every module uses. Nothing here holds business rules; it gives modules a safe way to reach
the database, publish events, check access, encrypt, send platform email and format values.

| Path | What it is |
| --- | --- |
| `db/tenant.ts` | `withTenant()`, `withPlatform()`, `withSystem()`, `withAnonymous()`: every query runs inside one of these. Each opens a transaction with an HMAC-signed context Postgres verifies, so RLS applies. |
| `db/client.ts` | The connection pool (one per request on Workers) and the `Queryable` type module functions take. |
| `db/migrate.ts`, `db/migrations/` | Numbered SQL migrations, applied once each by the owner role (`npm run db:migrate`). |
| `db/bootstrap.ts`, `db/up.ts`, `db/context-key.ts`, `db/seed.ts` | Local and CI setup: database and roles, the context signing key, fictional demo data. |
| `events/contracts.ts` | Every event type and its payload. Add new events here first. |
| `events/outbox.ts` | `publish()`: writes an event in the caller's transaction (transactional outbox). |
| `events/consume.ts` | `registerConsumer()` and `dispatchEvents()`: delivers outbox events to module consumers. |
| `security/request-context.ts` | `requireActor()` for pages and actions, the session cookie, caller IP and user agent. |
| `security/guard.ts` | Resolves a session to an actor, checks a permission and runs work in the right context. |
| `security/audit.ts` | `audit()`: appends to the audit log in the caller's transaction. |
| `security/crypto.ts` | AES-256-GCM per purpose (MFA, vault, connections, per-business recordings/texts/images), tokens and hashes. |
| `security/prompt-guard.ts` | The prompt-injection guard for every AI call: cleans text, removes instruction-like lines, fences sources in a random tag, keeps only cited points, scrubs contact details from drafts. Shared so every product fences text the same way (`docs/ai-layer-map.md` R3). |
| `security/rate-limit.ts` | Database-backed sign-in throttling and lockout. |
| `security/webhook-signature.ts` | Constant-time HMAC check with a replay window. |
| `security/body.ts`, `security/client-ip.ts`, `security/home.ts` | Size-capped body reads, trusted client IP, landing page per role. |
| `mail/mailer.ts`, `mail/templates.ts` | Platform email (account access, security notices, receipts) by template only: no free text, never outreach. |
| `compliance/calling-hours.ts` | 8am to 9pm local calling window by US area code. |
| `config.ts`, `format.ts` | The public base URL, and number/date formats as drawn in the design. |

Rules: no module-specific logic here, no SQL on module schemas (only `platform` and `app` infrastructure), and nothing
that reads secrets into a response.
