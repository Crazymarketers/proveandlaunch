# Architecture

## The parts

```
 customers                      gateway (sms/gateway, Kotlin)                      partners
 ─────────                      ─────────────────────────────                      ────────
 SMPP client ──bind/submit──▶  SMPP front door ─┐                                ┌─▶ partner A (SMPP)
 HTTP client ──POST /v1/...──▶ HTTP front door ─┼─▶ AcceptPipeline ─▶ LaneQueue ─▶ Router ─▶ Partner binds ─┼─▶ partner B (SMPP)
 web composer ─(app, via DB)─▶ campaign feeder ─┘        │                          │            └─▶ partner C (HTTP)
                                                         ▼                          ▼
                                                 Postgres `messaging`  ◀── reports / inbound ◀── partners
                                                         │
 app (Next.js, products/messaging/messaging) ◀── reads, console actions, reports, ledger (`billing`)
```

- **Gateway** (`sms/gateway`): a long-running JVM service on our own small server with a fixed IP (partners allow-list
  it). It owns every socket: customer binds in, partner binds out, HTTP API. It is the only thing that sends.
- **App module** (`products/messaging/messaging`): runs in the web app on Cloudflare. It owns the `messaging` schema and gives the
  console and the Marketing department their server actions: logins, keys, sender IDs, prices, routes, partners,
  campaigns, reports. It never opens a socket to a partner.
- **Database**: the same Supabase Postgres, schema `messaging`. The gateway connects with its own role
  (`proveandlaunch_smsgw`) that can only call a small set of `messaging.gw_*` functions (see `data-model.md`).

## A message's path

1. **In.** SMPP `submit_sm`, HTTP `POST /v1/messages`, or a campaign row released by the feeder.
2. **Accept** (`AcceptPipeline`, the same for every door, all in memory, no network call):
   1. Login allowed for this class and sender ID; business not paused; SMS switched on for the business.
   2. Number valid, country allowed, network found (prefix table; later HLR).
   3. Text decoded, parts counted (GSM-7 / UCS-2, concatenation checked), part limit.
   4. Opt-out list and, for marketing, DND list: skipped numbers are refused with their own code and never charged.
   5. Content rules (block / hold / warn) and protected sender IDs.
   6. Promo hours for marketing (outside 08:00–20:00 Lagos the message is scheduled for 08:00, or refused if the
      customer asked for no delay).
   7. Price found for country + network + class; balance covers it.
   8. Rate limit (token bucket per login) and queue room.
3. **Save and charge.** The accepted message and its charge are written in one database transaction
   (`messaging.gw_accept`). Only after that commit does the customer get the message id. If the save fails, the
   customer gets a temporary error and nothing is charged.
4. **Queue.** The message enters its lane (OTP, transactional, marketing) with its release time and expiry
   (`queuing.md`).
5. **Route.** The router picks the partner for country + network + class from the ordered list (`routing-and-failover.md`).
6. **Send.** The partner bind submits, inside its window and rate; the partner's message id is stored.
7. **Report.** The partner's delivery report updates the message's state and is passed to the customer (SMPP
   `deliver_sm` or an HTTP webhook) with our own message id and our own status words.

## What runs where, and why

| Concern | Where | Why |
| --- | --- | --- |
| Sockets, binds, windows, rate limits | Gateway | Needs a long-lived process and a fixed IP; Workers can't hold TCP binds |
| Acceptance rules | Gateway (in memory) | Must answer in milliseconds; rules are loaded from the DB and refreshed |
| Money | Database function, ledger | One ledger for the platform; charge and save happen together |
| Console and Marketing actions | App | Same sign-in, permissions, audit log as the rest of the platform |
| Campaign uploads (up to 1M numbers) | Browser → app → DB | Parsed and de-duplicated in the browser, checked again on the server |

## Restart and crash safety

The gateway keeps no state that is not in the database, except the in-memory queue, which is rebuilt on start from
messages in state `queued` or `submitting`. A message stuck in `submitting` after a crash is checked against the
partner's report or marked `unknown` and handled by the rules in `reliability.md`. Nothing is sent twice by accident.
