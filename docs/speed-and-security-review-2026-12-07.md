# Speed sweep and security review, 2026-12-07

Scope: `main` at 5d5e49f (PRs 61 to 66 since the 2026-12-06 review: own-lead import and ads, Sign in with a partner on
the console, company email, partner key changes, daily-allowance messages and the personal assistant tools), plus a
performance sweep of the whole app. Security standard: OWASP ASVS 4.0.3 Level 2. Findings fixed in earlier reviews are not
repeated.

Baseline before changes: 2,310 tests pass, typecheck and lint clean (two old lint warnings). After: 2,323 pass, typecheck,
lint and `next build` clean.

**Before merging, apply 0066 and 0067 on Supabase as the owner, in that order.** The code reads the new
`identity.users.email_verified` column (0067), so merging first would break company email and new staff logins. The policy
rewrite in 0066 runs in a DO loop, so the Supabase SQL editor may warn "RLS not enabled": choose "Run without RLS".

## Speed

The app spends most of its time waiting on the database: every query goes Worker → Hyperdrive → Supabase. So the work
below cuts round trips and makes Postgres do less per row. Nothing on screen changed.

| # | Finding | Effect | Status |
|---|---|---|---|
| P1 | Row-level security worked out the request context once per row, not once per query | Counting 20,000 rows for one business: about 500 ms before, about 4 ms after (measured locally) | Fixed (0066) |
| P2 | Every transaction spent a round trip on `begin` and another on setting the context | One round trip saved on every transaction | Fixed |
| P3 | Every page and action wrote the session's idle timer, in a second transaction, and a page's layout and the page each looked the session up | Most requests now do one lookup in one transaction and no write | Fixed |
| P4 | `integrations.provider_calls` (one row per partner call, the fastest-growing table) had no index, yet every console page reads its last 24 hours | Indexed by partner and time, and by business and time | Fixed (0066) |
| P5 | The lead import ran about six queries per person (about 3,000 for 500 people) inside one transaction | 12 queries for 500 people (a test holds it under 40) | Fixed |
| P6 | Console → Integrations ran three queries per partner one after another (about 150 since the assistant tools were added) | Three queries in all | Fixed |
| P7 | The Learning funnel and loop map ran 6 to 10 queries per experiment, for up to 100 experiments | Three and five queries in all | Fixed |
| P8 | Company email's connect step calls Google or Microsoft inside the owner's transaction (holds a connection up to 15 s) | Rare (once per business); left as is | Open, low |
| P9 | Static files, fonts and the browser phone were already right: build files are cached for a year, fonts are self-hosted, the phone library loads only when a call starts, and the Worker runs next to the database | Nothing to do | — |

### P1. Row-level security once per query (0066)

Policies called `app.current_tenant()`, `app.is_platform()`, `app.is_staff()` and others bare. Each reads the signed
context through `app.ctx()`, which looks up the signing key and checks an HMAC, and Postgres ran them again for every row it
looked at. Wrapped as `(select app.current_tenant())`, Postgres evaluates each once per query. This is Supabase's own advice.

0066 rewrites every policy that calls an `app.<name>()` with no arguments, keeping exactly the same rule. Functions that take
a column (`app.support_open(tenant_id)`) depend on the row and stay as they are; they only run when the caller is staff.
`tests/db/rls-initplan.test.ts` fails if a later migration adds a policy the old way, and checks isolation still holds.

### P2. One round trip to start a transaction (`shared/db/tenant.ts`)

`begin` and `set_config('app.ctx', …)` now go as one query. The context is written into the SQL text, which is only allowed
because a signed context is always base64, a dot and hex: anything else is refused (`isSafeContext`, tested). The database
still checks the HMAC, so a made-up context gets nothing. If the database or a pooler ever refuses a two-statement query,
the process falls back to two round trips by itself; `DB_COMBINED_BEGIN=off` forces that.

### P3. Session checks (`platform/identity/sessions.ts`, `shared/security/guard.ts`)

The lookup and the idle-timer refresh share one transaction, and the timer is refreshed at most once a minute (the 30-minute
idle timeout is then exact to within a minute). Within one page render, React's `cache()` answers the page's session check
from the layout's. Server actions and API routes still check afresh every time.

## Security

| # | Severity | Finding | Status |
|---|---|---|---|
| M1 | Medium | Any owner could make a login named as someone else in the company and send email as them through the company account | Fixed (0067) |
| L1 | Low | Partner sign-in token calls followed redirects, which would resend the client secret and code | Fixed |
| L2 | Low | The lead import's formula guard could be skipped with a control character before `=` | Fixed |
| L3 | Low | Google and Microsoft token calls for calendars and company email also follow redirects | Open |
| I1 | Info | Microsoft 365 company mode lets our app send and read mail for the whole organisation | Open, guidance |
| I2 | Info | Presidio, Docling and other local assistant services have no login of their own | Open, deploy note |
| I3 | Info | Apollo's sign-in has no PKCE (Apollo doesn't offer it) | Accepted |

### M1. Sending as an address nobody proved (ASVS 4.1.3, 2.5)

Company email (PR 63) sends as each person's sign-in address through one Google Workspace delegation or one Microsoft 365
approval, which covers every mailbox in the company. Staff logins (PR 45) let any owner make a login with any email typed in,
with nothing proving the address. So a co-owner who is not a Workspace or Microsoft 365 admin could make a sales login called
`ceo@their-company.com` and send email as the CEO, and in Microsoft 365 read replies to it.

Fix: `identity.users.email_verified`. True for sign-up, an accepted emailed invitation and a password reset by email link
(each needs the inbox). False for a login an owner or the super admin typed in, including those made since PR 45 (backfilled
from the audit log). The company account only sends for a verified address; the person is told to use "Forgot password" to
get a link at that address, or connect their own mailbox. A trigger stops the app marking an address verified itself, and a
changed address must be proved again. Test: `platform/tests/integrations/company-mail.test.ts`.

### L1 and L3. Redirects on token calls (ASVS 9.2.1)

The token, refresh and revoke calls for Sign in with a partner carry the client secret and a code or token. A 307 or 308
answer would make `fetch` send that body on. They now refuse redirects (`platform/integrations/platform-oauth.ts`). The same
pattern exists in the shared Google and Microsoft helper (`adapters/calendar-http.ts`); the hosts are fixed provider
addresses, so it is low, and it is left for a change that can test every calendar and mailbox path.

### L2. Formula guard in the import (ASVS 5.2.2)

`clean()` turned control characters into spaces after deciding whether a cell started with `=`, `+`, `-` or `@`, so
`\u0001=HYPERLINK(…)` kept its `=`. It now strips spaces and formula characters together. The business data export already
prefixed such cells with `'`, so this was defence in depth.

### I1. Microsoft 365 company mode reach

Admin consent gives our app Mail.Send (and Mail.Read for replies) across the organisation. The app only ever uses it for the
person's own verified address, but the grant itself is wide. The owner's setup page should tell Microsoft 365 admins they can
limit it to a mail-enabled group with Exchange "RBAC for Applications". No code change.

### I2. Local assistant services

`services/assistant/docker-compose.yml` binds every port to 127.0.0.1, so nothing is reachable from outside. Presidio and
Docling's health address have no login of their own: when they move to a real server, put them behind the same access token
the console checks, or a private network.

## Checked and fine

Sign in with a partner: super admin only at start, callback and sign-out; state and PKCE verifier in an encrypted
`__Host-` cookie bound to the super admin, partner and ten minutes; tokens encrypted with the partner and column as
associated data and never returned; refreshes under a row lock; every step audited. Company email: owner only at every step;
the organisation and domain come only from the provider's own token answer (fetched directly over TLS, which OpenID Connect
allows instead of a signature check); one organisation per business (unique index); Google admin and Microsoft admin role
checked. Partner keys: 16 to 16,384 visible ASCII characters, so a key can't break the header it is sent in; a refused key is
never saved, an unchecked one is saved and shown as unchecked; the key never reaches a log or the audit entry. Assistant tool
checks: free reads only, redirects refused, self-hosted addresses must be https (http only for localhost outside production).
Lead import: owner or salesperson only, ad attribution owner only and checked against the business's own launches,
opt-outs and do-not-contact skipped and never stored, audit holds counts only.
