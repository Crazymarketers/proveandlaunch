# Data and privacy

Adds to sections 2 and 11 of `docs/products/shared-rules.md`.

## Storage

- Phone numbers are stored as `bigint` (E.164 digits) for size and speed, with an HMAC fingerprint for lookups that
  must not reveal the number (DND learned list, opt-outs, logs).
- Message text is encrypted at rest and kept **90 days**; everything else about a message (status, parts, price,
  route, times) is kept **2 years**. Older rows move to the monthly archive (R2) and leave Postgres.
- Only the current and previous month are hot in Postgres.

## Who may see what

| Person | Sees |
| --- | --- |
| Business user with SMS permission | Their own business's messages, numbers and reports |
| Super admin | Counts, routes, partner health and costs. Message text only through an audited "view message" action with a reason |
| Gateway | What it needs to send. It connects with its own database role, limited to the `messaging` schema |

- Every tenant table has `tenant_id` and forced row-level security. The gateway's role cannot bypass RLS for tenant
  data; platform tables (partners, routes, price lists) are platform-only.
- Partner passwords and keys are encrypted (`shared/security/crypto.ts`) and shown only masked.

## Logs

No full numbers, no message text, no passwords or keys in logs. Use the fingerprint or the last 3 digits.

## Uploads

Number lists up to 1 million numbers are parsed, normalised and de-duplicated in the browser, then sent compactly.
The server checks them again; it never trusts the browser.

## Deletion and backups

- The 30-day deletion rule (`platform/privacy`) applies to SMS data too.
- The `messaging` schema is added to `scripts/backup/backup.ts`; a test fails if it is missing.
- A migration never drops data without a checked backup first.
