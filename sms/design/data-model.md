# Data model

One schema, `messaging`, owned by `products/messaging/messaging`. Every business table has `tenant_id` and forced row-level
security; platform tables are platform-only. Migration `0085_messaging.sql` creates it.

## Business tables (tenant_id, forced RLS, support gate)

| Table | Holds |
| --- | --- |
| `smpp_logins` | SMPP system_id, Argon2id password hash, allowed IP ranges, rate, bind limit, allowed classes, status, last bind |
| `api_keys` | HTTP API keys: a public prefix, the SHA-256 hash of the secret, label, status, last use |
| `sender_ids` | Sender names a business may use, per country, with status (requested, approved, refused) |
| `messages` | One row per accepted message part group: ids, door, sender, number (bigint), country, network, class, parts, encoding, status, partner (platform-only id), timestamps, error, price charged |
| `message_texts` | The text, encrypted with the business's own key, deleted after 90 days |
| `charge_carry` | Each business's fraction of a credit not yet written to the ledger (see `money.md`) |

Number storage: E.164 digits as `bigint` (8 bytes, fast to index). Where the number must not be readable
(learned DND list, logs), an HMAC fingerprint is used instead.

Who may read: owner and anyone with SMS permission in that business; platform staff only in a support session the
owner opened (support gate). Message text: only through an audited action.

## Platform tables (platform-only RLS)

| Table | Holds |
| --- | --- |
| `partners` | Name, kind (SMPP/HTTP), host, port, TLS, bind settings, TPS, window, currency, status, encrypted credentials |
| `routes` | Country + network + class (+ optional business) → ordered partner list with weights |
| `partner_prices` | What a partner charges us per part, by country + network + class, in its currency, from a date |
| `rate_cards` | What we charge per part, by country + network + class, in micro-credits, from a date |
| `fx_rates` | Dated exchange rates used to compare costs and show prices in a business's currency |
| `content_rules` | Block / hold / warn rules per country and network, with the reason shown to customers |
| `protected_senders` | Sender names nobody but their owner may use |
| `dnd_fingerprints` | Numbers learned as DND from partner refusals (fingerprints only) |
| `partner_health` | Per partner, per network, per hour: sent, delivered, failed, report delay, score |

Unreachable numbers (0094): `number_reach` (msisdn bigint key, failure days, first/last failure, last delivery,
blocked; since 0126 also failures since delivery, delivered_count, failed_count, first_seen_at, and a row for every
number a partner was given), `reach_settings` (one row; 0126 adds min_failures, default 5, and rebuilt),
`reach_businesses` (tenant_id, charge_skipped). `messages.waived_ucr` holds what
a free skip would have cost.

## The gateway's database role

The gateway connects as `proveandlaunch_smsgw`. It has **no grants on any table**. It can only execute a short list
of `messaging.gw_*` functions:

| Function | Does |
| --- | --- |
| `gw_login(system_id)` | Returns the login's hash, allowed ranges and limits (for the bind check) |
| `gw_config()` | Returns routes, content rules, protected senders and partners (without secrets) for the in-memory caches |
| `gw_api_key(prefix)` | Returns an HTTP key's hash, mode and limits for the request check |
| `gw_allowed_ranges()` | Every allowed range of every active login, so the front door can close strangers before a bind |
| `gw_report(partner, ref, status, error)` | Records a partner's delivery report and says which customer to tell |
| `gw_accept(batch)` | Saves accepted messages and charges them in one transaction; refuses the whole batch if the balance is short |
| `gw_open(after, n, before)` | Hands unfinished messages back after a restart, and to the 30-second sweep (released and orphaned messages); held ones are not open |
| `gw_accepted(door, cred, ref)` | Answers a save whose reply was lost, for the same login or key only, so a retry is charged once |
| `gw_claim(ids)` | Moves messages to `submitting` before they leave; only one caller gets each, so nothing is sent twice |
| `gw_lease()` | The single-sender lock, held on its own connection while the gateway runs |
| `gw_mark(updates)` | Records submits, partner ids, costs and failures, in batches; only forward moves apply |
| `gw_partner_secret(id)` | Returns one partner's encrypted credentials (decrypted only inside the gateway) |

Each function checks its inputs and touches only the business the login or key belongs to. They run as the table
owner (which is exempt from row-level security), so that scoping is written into each function and covered by
`products/messaging/tests/messaging/messaging.test.ts`. If the gateway's database password leaked, an attacker could do only what these
functions allow; they could not read other tables, list businesses' messages, or touch the audit log.

The app (`proveandlaunch_app`) can never read a password hash, a key hash or a partner's credentials back: those
columns are left out of its column grants. It can't insert messages either: only `gw_accept` saves a message, and
always with its charge.

## Retention and size

- `message_texts` rows older than 90 days are deleted daily.
- `messages` from a month that ended over 90 days ago are archived to R2 once a month
  (`.github/workflows/sms-archive.yml`, after a fresh backup with its restore check): written as NDJSON in one
  consistent read (texts are gone by then; `report_url` is left out), compressed, encrypted, uploaded under a name no
  other export can take, downloaded back and checked, and only then removed. Removal deletes exactly the recorded
  messages, and only those whose status has not changed since the export; a changed one goes out in a later export.
  Each business's prices for removed messages move to `archived_totals`, so the daily money check still adds up.
  A run that stops part-way is resumed by the next run (the copy in R2 is checked again first).
- Archives are deleted after 2 years; any message still in the database after 2 years is deleted by the daily purge,
  its price kept in `archived_totals`.
- `messages` is partitioned by month so old months drop cheaply (phase 2; phase 1 uses an index on accepted time).
- The `messaging` schema is listed in `scripts/backup/backup.ts`.

Held messages (a content rule's `hold`) are saved with status `held` and leave it only through
`messaging.decide_held`, which only the super admin can call (app: `decideHeldMessage`, audited): released to
`queued` for the sweep, or refused to `rejected` (the charge stands; refunds are manual).
