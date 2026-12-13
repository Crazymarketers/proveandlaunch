# HTTP API

For customers who don't use SMPP. Same rules, same prices, same status meanings: every request goes through the same
`AcceptPipeline`.

## Keys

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
`sender_not_registered`.

## Delivery reports to webhooks

- Sent to the message's `report_url` or the business's default URL, as JSON, signed with HMAC-SHA256 over
  `timestamp.body` with a per-business secret, header `PL-Signature: t=…,v1=…`.
- Retried with growing waits for up to 24 hours; failures show on the Developers tab (later).
- Webhook URLs are checked against private and internal addresses (no SSRF).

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
