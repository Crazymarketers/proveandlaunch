# HTTP API

For customers who don't use SMPP. Same rules, same prices, same status meanings: every request goes through the same
`AcceptPipeline`.

## Signing in

- Each person signs in with their **SMS username and the SMS password their owner sets** (decision 0004, migration
  0106): `Authorization: Basic base64(username:password)`, over TLS only. Never in the URL: a request with
  `username`, `password`, `api_key` or similar in its query is refused with `credentials_in_url` before anything is
  looked up.
- A wrong password and an unknown username get the same 401 after the same Argon2id work. After a right password the
  caller may hear `sms_password_off` (switched off, SMS off for the business, or locked by us) or `ip_not_allowed`.
- Addresses: only those the owner listed, unless the owner chose "any address" for this person (audited).
- Lockout (429 `locked`): per address, per address and username, and per username from addresses that haven't signed
  in lately; unknown usernames count the same, so 429 says nothing about whether a name exists.
- Every send counts against the person's allowance and the owner's rules: `allowance_used` and
  `not_allowed_by_owner` (403). `POST /v1/messages/estimate` answers `can_send` (true, false, or null when the check
  couldn't run) and `refusal`. Every error body carries `code` and its `number` (sms/api/codes.json).

## Old keys (before 0106)

- A key looks like `pl_live_<prefix>_<secret>`. We store the prefix and the SHA-256 hash of the secret, never the key.
  It is shown once, when made. Lost keys are replaced, not recovered.
- Sent as `Authorization: Bearer <key>` only. Never in the URL (the current platform puts passwords in URLs; they end
  up in logs and browser history).
- Optional IP allow-list per key. Keys can be revoked at once; every make and revoke is audited.
- Test keys (`pl_test_…`) run every check and answer like the real thing but send nothing and charge nothing.

## Endpoints (v1)

| Method and path | Does |
| --- | --- |
| `POST /v1/messages` | Send one message to one or more numbers (up to 1,000 per request) |
| `GET /v1/messages/{id}` | Status and history of one message |
| `GET /v1/messages?since=…&status=…` | List recent messages (paged) |
| `POST /v1/messages/estimate` | Parts, per-network breakdown and cost, without sending |
| `GET /v1/balance` | Credits left |

Request body for a send:

```json
{ "from": "MyShop", "to": ["2348031234567"], "text": "Your order has shipped.", "class": "transactional",
  "send_at": "2026-12-20T09:00:00+01:00", "validity_minutes": 1440, "reference": "order-123" }
```

- `report_url` is refused ("isn't available yet") until webhooks are built.
- `class` must be one the key is allowed (set by the super admin; default transactional and marketing). DND and
  promotional hours apply to marketing, so a key can't send promotions as transactional unless we allowed it.

- `Idempotency-Key` header: the same key within 24 hours returns the first answer and sends nothing again. While the
  first request is still running, or if it stopped part way, the key answers 409 `idempotency_pending` and is never
  run again: check `GET /v1/messages` for your `reference`, or use a new key.
- The answer lists each number with its message id, parts and price, or the reason it was refused.

## Status codes

HTTP status for the request (`202` accepted, `400` bad input, `401` bad key, `402` no credit, `403` not allowed,
`409` idempotency clash, `429` too fast with `Retry-After`, `503` busy). Each refused number carries the same code
and plain meaning as SMPP (`sms/gateway/README.md`), for example `dnd`, `blocked_content`, `no_credit`,
`sender_not_registered`, `sender_not_transactional` (the sender name isn't approved for transactional messages),
`sender_not_allowed_here` (the route for that number carries only listed sender names) and `class_not_allowed`
(transactional messages aren't turned on for the business).

## Delivery reports to webhooks

- When a message sent through the API ends (delivered, failed, expired, rejected, unknown or cancelled), a report is
  posted to its own `report_url` or else the business's default webhook (set by an SMS manager; `setWebhook`).
  Queued in the database in the same transaction as the status change, so none is lost.
- Body (JSON, never the message text): `event` (`message.status`), `event_id`, `id`, `status`, `error_code`,
  `error_meaning`, `reference`, `to`, `parts`, `done_at`.

## Error codes and their meanings

`GET /v1/messages`, `GET /v1/messages/{id}` and webhooks give `error_code` with `error_meaning`, a plain sentence
(`messaging.gw_error_meaning`), so nobody has to look a code up. Codes come in three kinds:

- our own: `held_refused`, `text_unreadable`, `restart`, 1025 (Do-Not-Disturb), 1026 (blocked word), 1027 (no
  credit), 1040 (no route), 1041 (all routes busy), 1042 (only part sent);
- SMPP status numbers (decimal) from a partner refusing the message, for example 11 (number not valid) or 88 (too
  busy);
- `dlr:<n>`: a network's code from a delivery report. Common GSM codes are named (for example `dlr:27`, phone off or
  out of coverage); these vary by network, so the meaning says "usually".
- Signed: `PL-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. The secret
  (`whsec_...`) is shown once when the first address is set, when the host changes and when rotated. To check a
  report: take `t` and `v1`, refuse it if `t` is more than 5 minutes from now, compute the HMAC over `t`, a dot and the
  raw body exactly as received, and compare with `v1` in constant time (for example Node's `crypto.timingSafeEqual`).
  Drop a report whose `event_id` you already have: a retry repeats it (it is also sent as `PL-Event-Id`).
- Any 2xx is success. Otherwise retried after 30 s, doubling to at most an hour, for 24 hours. Businesses see the last
  error only as `HTTP nnn` or "could not reach".
- Addresses: https only, a public host (no private, loopback, metadata or internal addresses, checked when saved and
  again on the resolved address before every post), port 443 or 1024 and up, no redirects followed. Each post ends
  within 15 s. At most 2 reports per business are in flight and 10,000 waiting; reports are deleted after 7 days.
- When the business changes its webhook, waiting reports go to the new address; when it removes it, they are dropped.

## Limits

Per key: requests per second and numbers per second (token buckets, the number bucket holds one full request),
set per plan by the super admin. Up to 1,000 numbers and 512 KB per request; one send may take at most 60 seconds,
and numbers not reached in time are refused as `temporary`.

## Where it runs

On the gateway (same process, separate port, behind TLS), so it shares the in-memory rules and queue.

**Hosting (finding S-054):** the JDK server reads headers on its worker threads, so slow connections can tie them up.
In production the API port sits behind a reverse proxy (for example Caddy or nginx on the same server) with short
header and body timeouts and connection caps per address and per IPv6 /64. The web app's
own composer and campaigns use the same path through the database feeder, not this API.

## Numbers that never receive texts (migration 0094)

For a business the super admin checks against the unreachable list, a text to a listed number is still accepted with
an id, but the send answer says `status: "rejected"` with `error_code` `skipped:unreachable` (also for a
number blocked by hand), and it is never handed to a partner. The usual webhook report follows (`rejected`, with the plain meaning), and an
SMPP client gets a REJECTD receipt about a second after its submit answer. Whether it was charged depends on the
business's setting; the business never sees the list itself.
