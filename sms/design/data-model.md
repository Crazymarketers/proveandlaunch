# Data model

One schema, `messaging`, owned by `modules/messaging`. Every business table has `tenant_id` and forced row-level
security; platform tables are platform-only. Migration `0083_messaging.sql` creates it.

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

## The gateway's database role

The gateway connects as `proveandlaunch_smsgw`. It has **no grants on any table**. It can only execute a short list
of `messaging.gw_*` functions:

| Function | Does |
| --- | --- |
| `gw_login(system_id)` | Returns the login's hash, allowed ranges and limits (for the bind check) |
| `gw_config()` | Returns rate cards, routes, content rules, partners (without secrets) for the in-memory caches |
| `gw_accept(batch)` | Saves accepted messages and charges them in one transaction; refuses the whole batch if the balance is short |
| `gw_claim(lane, n)` | Hands queued messages to the sender after a restart |
| `gw_mark(updates)` | Records submits, partner ids, reports and failures, in batches |
| `gw_partner_secret(id)` | Returns one partner's encrypted credentials (decrypted only inside the gateway) |

Each function checks its inputs and works only on the business the login belongs to. Inside, it sets a signed
**system** context for that business, so the normal row-level security still applies to every statement it runs.
If the gateway's database password leaked, an attacker could do only what these functions allow; they could not read
other tables, other businesses' messages, or the audit log.

## Retention and size

- `message_texts` rows older than 90 days are deleted daily.
- `messages` keeps the current and previous month hot; older months are exported to the R2 archive monthly and
  removed after the export is checked. Kept 2 years in total.
- `messages` is partitioned by month so old months drop cheaply (phase 2; phase 1 uses an index on accepted time).
- The `messaging` schema is listed in `scripts/backup/backup.ts`.
