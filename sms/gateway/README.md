# SMS gateway (our own SMPP server)

The server businesses connect to when they send SMS through Prove and Launch over SMPP, the protocol bulk-SMS
software already speaks. It checks the login, applies every sending rule, charges when it accepts a message, queues it
in priority lanes and sends delivery reports back. It belongs to the **Marketing** product (SMS first).

It is a separate service (Kotlin on Java 21, [jSMPP](https://github.com/opentelecoms-org/jsmpp) 3.0.2 for the
protocol) because SMPP needs long-lived TCP connections, which Cloudflare Workers can't hold. The design and every
decision behind it are in `/mnt/project-files/sms-gateway/reports/SMS gateway build research.md` and
`docs/decisions/0002-own-sms-gateway.md`.

## What this first step does

| Part | What it does | Where |
| --- | --- | --- |
| Logins | `bind_transmitter`, `bind_receiver`, `bind_transceiver` with Argon2id passwords (same hash format the app writes), a **required** IP allow-list, failed-bind lockout (5 in 15 minutes per address; 10 per login from its allowed addresses), a cap on connections per login, per address and in total, idle sockets closed after 10 seconds without a bind | `auth/`, `smpp/SmppFrontDoor.kt` |
| TLS | Optional TLS 1.2/1.3 on the SMPP port from a PKCS#12 keystore | `smpp/Tls.kt` |
| Speed limit | Messages per second per login across all its connections (token bucket); over the limit gets `ESME_RTHROTTLED` | `policy/TokenBucket.kt` |
| Reading messages | GSM-7, ASCII, Latin-1 and UCS-2; `short_message` or `message_payload`; client-split parts (UDH) | `text/SmsText.kt` |
| Acceptance rules | Message class, a well-formed sender ID (any name since 0124; the database refuses generic and protected names), length (10 parts max), number and country, price, blocked words and links, DND, queue room, then the charge | `accept/AcceptPipeline.kt` |
| Charging | Per part, in the business's own currency, at acceptance, no automatic refunds (decided 2026-12-11) | `billing/` |
| Queue | Lanes: one-time codes, then transactional, then marketing. Marketing outside 08:00–20:00 Lagos time waits until 08:00. Promotional wording on the transactional route is held for review | `queue/LaneQueue.kt`, `policy/PromoHours.kt` |
| Delivery reports | `deliver_sm` receipts (standard text plus `receipted_message_id` and `message_state`) on the login's receiver connections; kept (up to 10,000 per login) until one binds. The message text is never repeated in a report | `smpp/ReportDispatcher.kt` |
| Event log | One JSON line per event on stdout: binds, refusals and why, drops. Never passwords, message text or phone numbers | `ops/Audit.kt` |
| Health | `GET /health` on 127.0.0.1:8275 with counts only | `ops/HealthServer.kt` |

## Database mode (step 4)

`SMSGW_MODE=db` connects as `proveandlaunch_smsgw`, a role that can only call the `messaging.gw_*` functions in
migration 0085 (no table rights). In this mode:

| What | How | Where |
| --- | --- | --- |
| Logins | `gw_login` by system id, cached 30 seconds; a login works only while it is active **and** its business has the SMS add-on on. IP ranges for the first check come from `gw_allowed_ranges` | `db/PgStores.kt` |
| Prices | `gw_prices` every 60 seconds, the same order as the app: the business's own price first, then the most specific network and class | `db/PgStores.kt` |
| Saving and charging | Each accepted message goes through `gw_accept` **before** its id is returned: one transaction checks the sender name and times, prices it, saves it and charges it (whole credits to the ledger, fractions carried). The text is encrypted with the business's own key derived from `SMS_TEXT_KEY`. A save whose answer is lost is retried once with the same ref; the database answers the duplicate from `gw_accepted`, so the customer is charged once | `db/PgStores.kt`, `db/TenantCrypto.kt` |
| Sending once | `gw_claim` moves a message to `submitting` before it leaves and answers only one caller; only one gateway runs at a time (`gw_lease`, a lock held on its own connection) | `Gateway.kt`, `db/PgDurable.kt`, `db/Lease.kt` |
| Progress | `submitting` → `delivered`/`failed`/`expired`/`unknown`, written in batches every 200 ms by `gw_mark` on its own connection; status only moves forward; a refused change is logged and skipped, never blocks the rest | `db/StatusWriter.kt` |
| Restart and sweep | At start `gw_open` reloads everything accepted but not finished; every 30 seconds the sweep picks up messages the super admin released and any saved message the gateway lost track of. Messages caught mid-send are marked `unknown`, never sent twice; expired ones are marked expired | `db/PgDurable.kt` |
| Held messages | A `hold` rule saves the message as `held`. It is never in memory and never sent until the super admin releases it (`decideHeldMessage` in the app, audited) | `accept/AcceptPipeline.kt` |
| Content rules | The super admin's text **and sender** rules from `gw_config`, reloaded every minute; an action we don't know blocks | `Main.kt` |

Settings (all in `.env.example`): `SMSGW_DATABASE_URL` (JDBC; a remote host needs `sslmode=verify-full`, and a
password in the URL is refused), `SMSGW_DATABASE_USER` (default `proveandlaunch_smsgw`), `SMSGW_DATABASE_PASSWORD`,
`SMSGW_DATABASE_POOL` (default 4) and `SMSGW_TEXT_KEY` (the app's `SMS_TEXT_KEY`, used for SMS texts only; the
gateway never holds the recordings key). The role is made by `npm run db:up` locally and by
`scripts/sms-gateway-role.ts` on Supabase. `SMSGW_ENV` (local, staging or production) is required. Database mode sends
through partners (below); `SMSGW_ALLOW_LOOPBACK=true`, allowed only with `SMSGW_ENV=local` or `staging`, answers every
message "unknown" without sending it, for trying the gateway without a partner.

## Sending to partners (step 5)

| What | How | Where |
| --- | --- | --- |
| Partners, routes, costs | The super admin saves them in the app (`savePartner`, `setPartnerPassword`, `saveRoute`, `publishPartnerPrice` in `products/messaging/messaging`, audited, no screens yet). The gateway reads them from `gw_config` every minute; changed partners are rebound, removed ones closed | `db/PgPartners.kt`, `partners/PartnerPool.kt` |
| Partner passwords | Sealed by the app with `SMS_PARTNER_KEY` (AES-256-GCM, bound to the partner's id) and opened only by the gateway (`SMSGW_PARTNER_KEY`, read through `gw_partner_secret`). A new partner stays paused until its password is set. SMPP allows 8 characters: a longer one is refused when saved and skipped when loaded, and one partner whose password can't be opened never stops the others | `db/PgPartners.kt` |
| Binds | Each partner gets its set number of transceiver binds, kept up with enquire_link every 30 s and rebound with backoff (1 s to 60 s). Each bind has a window (unanswered submits) and the partner has a speed limit, one place per part. TLS checks the partner's certificate and host name | `partners/PartnerLink.kt` |
| HTTP-only partners | Partners with only an HTTP API (0107): one request per message, laid out by the partner's profile (`HttpProfile`), over a client pinned to the checked address (`PinnedHttp`, TLS with host name check, no redirects, 64 KB and 15 s caps). Busy or not sent goes to the next partner; anything that may have been taken ends unknown, never sent twice. Reports come to `/v1/partner-reports/<id>/<secret>` (needs `SMSGW_PUBLIC_URL`, https outside local). See `sms/design/partner-connections.md` | `partners/HttpPartnerLink.kt`, `partners/PinnedHttp.kt`, `partners/HttpProfile.kt`, `partners/PartnerReports.kt` |
| Where it may connect | The host is resolved and checked at every connect, and the socket goes to the checked address: public addresses only; RFC 1918 and IPv6 unique-local only for a partner marked `private_link`; loopback, metadata, carrier NAT, reserved and tunnelled forms never (except local development). Ports 1024 and up. In production a partner needs TLS or a private line | `partners/PartnerAddress.kt`, `partners/PartnerPool.kt` |
| Choosing a partner | The business's own route first, then the platform route, the exact network and class before `*`. With no route, any partner with a cost for that country, cheapest first. Demoted partners go last | `partners/Routes.kt` |
| Failover | Busy or temporary errors (throttled, queue full, system error) move to the next partner, up to two rounds; a permanent refusal (bad number) ends the message without trying others; no answer at all is `unknown`, never re-sent. With no partner up the message waits in the queue | `partners/RoutingSender.kt` |
| Parts | Sent in exactly the parts we charged for (GSM-7 or UCS-2, 153 or 67 characters a part, never splitting an escape or an emoji; counted by the same cutting), with a report asked for the first part only. A later part the partner is briefly too busy for is tried again 3 times; if it still can't go the message ends failed (our code 0x412) with our cost for the parts sent. No automatic refund (owner's rule) | `text/SmsText.kt`, `partners/PartnerLink.kt` |
| Reports | A partner's report is matched exactly by partner and its message id, after that partner's stated id rule (`report_id_format`: same, decimal given and hex reported, or the reverse; never guessed). Reports on the way (ENROUTE, ACCEPTED) are skipped. It settles the status and is passed to the customer under our id. After a restart the match comes from the database (`gw_report`), which answers only when the report moved the message on, so duplicates never reach the customer. Early reports wait on a small timer (1 s, then 4 s), at most 20 000 at once; a partner may push at most 4× its speed. Ids must be 1 to 65 printable characters. Our cost per message is saved with the partner and its reference | `Gateway.kt` (ReceiptIntake), `partners/PartnerIds.kt`, `db/PgDurable.kt` |
| Replies from phones | Received and audited only; storing them and the inbox come later | `partners/PartnerLink.kt` |

## HTTP API (step 6)

For customers who don't use SMPP. Database mode only, on `SMSGW_HTTP_PORT` (unset or 0 = off). Every number goes
through the same `AcceptPipeline` as an SMPP submit, so rules, prices and refusals are identical. Full contract:
`sms/design/http-api.md`.

| What | How | Where |
| --- | --- | --- |
| Sign-ins | `Authorization: Basic` with a person's SMS username and owner-set SMS password (decision 0004, migration 0106), checked with Argon2id (a right password is remembered for a minute under an HMAC with a per-process key). Only listed addresses, or any address if the owner chose it. Failed sign-ins limited by `auth/SigninGuard.kt` (per address, per address and username, per username from untrusted addresses; unknown names alike). Sends carry the person, so their allowance applies | `http/HttpApi.kt`, `db/PgStores.kt`, `auth/SigninGuard.kt` |
| Old keys | `Authorization: Bearer pl_live_<prefix>_<secret>` (or `pl_test_`). Only the SHA-256 of the secret is stored, compared in constant time; the mode is part of the key. Optional allowed addresses. Each key sends only the kinds of message the super admin allowed it (default transactional and marketing) | `http/HttpApi.kt`, `db/PgHttp.kt` |
| Test keys | Every check runs, nothing is saved, charged or sent; they read no real messages | `accept/AcceptPipeline.kt`, `gw_message` |
| Endpoints | `POST /v1/messages` (up to 1,000 numbers, each accepted or refused on its own), `POST /v1/messages/estimate`, `GET /v1/messages/{id}`, `GET /v1/messages` (keyset pages, 90 days), `GET /v1/balance` | `http/HttpApi.kt` |
| Idempotency-Key | The same key and body within 24 hours returns the first answer and sends nothing; a different body is refused (409). A request still running, or stopped part way, stays "pending" and is never run again | `gw_idem_begin`, `gw_idem_finish` |
| Input | JSON only, strict (no duplicate or unknown fields, depth 6, 512 KB, exact `\u` escapes); body checked before and while it is read | `http/JsonReader.kt` |
| Limits | Requests a second and numbers a second per key; 10 failed sign-ins from one address or /64 lock it out for 15 minutes; requests in flight capped (503 beyond); 60 s per send | `http/HttpApi.kt` |
| TLS | Same keystore as the SMPP port. Required in production; without it the API listens only on a loopback or private address | `Main.kt` |
| Campaigns from the web app | The feeder releases running campaigns each second at their speed (capped by the platform), interleaved by business, through the same acceptance rules as SMPP; marketing only in promo hours; the text is checked once (blocked pauses, held waits for the super admin); per-number refusals are counted, campaign-wide ones pause it with the number still waiting; numbers accepted before a restart are never charged twice | `campaign/CampaignFeeder.kt`, `gw_campaigns_due`, `gw_campaign_take`, `gw_campaign_mark` |
| Delivery reports to webhooks | When an HTTP message ends, a report is queued in the database (trigger) for its `report_url` or the business's webhook, signed with a per-business secret derived from `SMSGW_WEBHOOK_KEY`, posted to the checked address only (no private addresses, no redirects, 15 s per post, at most 2 per business at once) and retried for 24 hours. Off while `SMSGW_WEBHOOK_KEY` is unset | `http/Webhooks.kt`, `gw_webhooks_due` |

## Not built yet (next steps, in order)

1. **From step 5, later:** one re-send through another partner for transactional and OTP messages, automatic
   demotion by delivery rate, storing replies from phones.
2. Alerts, reconciliation, archive to R2 (step 8).
3. `query_sm` and `cancel_sm`; `submit_multi` (one message to many numbers).
4. Screens, when the owner says (sms/design/build-plan.md).

## Run it (development)

```bash
cd sms/gateway
./gradlew installDist
echo 'Ab3dEf9h' | build/install/sms-gateway/bin/sms-gateway hash-password   # copy the hash
cp dev-accounts.example.properties dev-accounts.properties                  # git-ignored; paste the hash
SMSGW_MODE=dev SMSGW_DEV_ACCOUNTS=dev-accounts.properties build/install/sms-gateway/bin/sms-gateway
```

Dev mode gives every login ₦1,000,000 of pretend credit, prices every Nigerian message at ₦4.00 a part and "delivers"
every message at once without it leaving the server. Settings are listed in `.env.example`.

## Test it

```bash
./gradlew test
# Also against Postgres, after `npm test` has built the app's test database:
# (the owner URL is test-only; the gateway's own URL never carries a password, its password defaults to the test one)
SMSGW_IT_OWNER_URL='jdbc:postgresql://localhost:54329/proveandlaunch_test?user=proveandlaunch_owner&password=owner-test-pw' \
SMSGW_IT_GW_URL='jdbc:postgresql://localhost:54329/proveandlaunch_test' \
./gradlew test --tests '*PgGatewayIT*'
```

218 tests (16 need the database and are skipped without it). A number the database skipped (unreachable list, 0094) never queued, with a REJECTD receipt after the submit answer; in Postgres, free when waived while a live number in the same run is delivered. Replies from phones read in GSM and UCS-2, a part header skipped, a failed save refused for a resend, stored once for the business that holds the number with its text sealed for it. Partner status reported to the database, kept down-since while still down and cleared when a bind is back; a refused partner reported as 0 up. A campaign from the web app released, saved, charged, finished and taken again after a simulated restart without a second charge. Database: an SMPP submit saved, charged and tracked to
delivered; an HTTP send saved, charged, read back by its own key only and replayed by Idempotency-Key; a message sent through a partner from the database with its cost recorded, and its report matched after a
restart; a badly formed sender and too little credit refused with nothing charged; restart recovery; claimed once
only; a lost save answer charged once; held until released; a refused status change skipped. Also: text encryption
in the app's format, JSON escaping, database URL rules, rule loading. Partners, against fake partners over real SMPP:
the report back under our id, failover when busy, a permanent refusal ends it, two rounds then failed, waiting with
no partner up, reports in hex only under that partner's rule (never guessed), reports on the way skipped, a busy later
part tried again, a refused later part ending failed, long messages in charged parts, over-long and unreadable
passwords skipped, plain-text partners refused in production; route order; allowed addresses (v4, v6, tunnelled forms);
id rules; a flood of unknown reports capped. Then: password hashing (including a hash made by the app), IP lists, lockout, connection caps, speed limit, text
and part counting, number cleaning and Nigerian networks, blocked words, the acceptance rules and charging, lane order
and promo hours, and end-to-end SMPP over TCP and TLS with a real jSMPP client (bind answers, throttling, delivery
reports on the same or a later receiver connection, long messages, refused operations, oversized PDUs, strangers'
addresses, client-split parts).

## For customers: what the server answers

The HTTP API's codes (a word and a number for each) are in `sms/api/codes.json` and on the public reference page
`/developers/sms-api`; this table is the SMPP side.

`service_type` picks the message class: blank = the login's default, `OTP`, `TXN` (transactional) or `MKT`
(marketing). Anything else is refused, so a typo never sends a promotion down the transactional route.

| command_status | Meaning | What to do |
| --- | --- | --- |
| `0x00000000` | Accepted and charged; the message id is in the response | Wait for the delivery report |
| `0x00000001` | Empty, or longer than 10 parts | Shorten the message |
| `0x00000004` | This connection can't send (receiver only) | Send on a transmitter or transceiver connection |
| `0x0000000A` | Sender ID can't be used (too long, too general, or another business's name) | Use your own name, up to 11 letters, or one of your own numbers |
| `0x0000000B` | Not a phone number, or a country your login can't send to | Check the number |
| `0x0000000D` | Too many connections open for your login | Close one, or ask for a higher limit |
| `0x0000000E` | Login refused (wrong details, address not allowed, login off or locked after failures) | Check details and IP; wait 15 minutes after repeated failures |
| `0x00000014` | Your queue is full | Retry later |
| `0x00000015` | `service_type` not recognised or not allowed for your login | Use blank, `OTP`, `TXN` or `MKT` |
| `0x00000045` | Text can't be read (unsupported `data_coding`, non-GSM bytes with coding 0) | Send UCS-2 (`data_coding` 8) |
| `0x00000058` | Sending faster than your limit | Slow down and retry |
| `0x00000401` | Marketing to a Do-Not-Disturb number | Not charged; send transactional only if it really is |
| `0x00000402` | Blocked words or links | Change the text |
| `0x00000403` | Not enough credit | Top up |
| `0x00000008` | We couldn't confirm the message was saved (database unreachable or slow) | Retry shortly |

## Security notes

- SMPP 3.4 passwords are at most 8 characters, so the IP allow-list is required (an empty list lets nobody in),
  failed binds lock out, and TLS is available. We generate passwords; customers don't choose them.
- Every login failure gets the same answer and runs the same password check, so nobody can learn which logins exist
  or which addresses are allowed. The reason is in our log only.
- Connections from addresses that no login allows are closed before any SMPP or password work. Limits count IPv6
  clients per /64, so one network can't pose as many addresses.
- Every PDU's claimed length is checked before memory is reserved (16 to 512 bytes before bind, up to 70 KiB after).
- Password checks use 19 MiB each, so only two run at once, a check that can't start within 2 seconds fails, and a
  locked address costs no password work. Failures from addresses a login doesn't allow never lock that login.
- A part the client split itself must fit in one SMS, its part numbers must make sense, the 10-part limit still
  applies, and split parts are checked together against the blocked words.
- Unknown system_ids are logged only as a keyed fingerprint, because people sometimes type a password there.
- `system_id` longer than 16 characters is refused, never cut down to match a real login.
- Message ids are 64 random bits, so ids can't be guessed.
- The audit log and health check never contain passwords, message text or phone numbers.

Open security findings for this service are S-020 to S-022 in `docs/findings.md` (TLS required in production,
supply-chain pinning in CI, log rate limits).

## Boundaries

The gateway never reads the app's tables directly. It only calls the `messaging.gw_*` functions, which book charges
through the platform ledger's own lock and function (shared rules, sections 3 and 4).
