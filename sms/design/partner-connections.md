# Partner connections

How the gateway talks to the partners who carry our messages to the networks (and to other countries).

## Kinds

| Kind | Used for | Notes |
| --- | --- | --- |
| SMPP 3.4 client bind | Most partners | Our main path: fast, reports come back on the same bind |
| HTTP | Partners without SMPP | One adapter per partner style; same `MessageSender` port |

Every partner sits behind the same port (`MessageSender`), with a timeout, retries with a cap, and a circuit breaker.

## SMPP binds out

- **Bind type**: transceiver where the partner allows it (send and receive on one connection); otherwise one
  transmitter plus one receiver.
- **Several binds per partner** where the agreed TPS needs it; traffic is spread across them.
- **Window**: the number of submits waiting for a response, per bind, set from the partner's limit (roughly TPS × round
  trip time). A full window means the next message waits.
- **Keep-alive**: `enquire_link` every 30 seconds; no answer in 10 seconds closes and rebinds.
- **Rebind** with growing waits (1 s, 2 s, 4 s … up to 60 s) and an alert after 1 minute down.
- **TLS** when the partner supports it; otherwise a private line or VPN, recorded per partner (`private_link`). In
  production a partner with neither is refused. Only a private-line partner may sit on a private address.
- **Addresses** are checked at every connect, on the address actually used; ports below 1024 are refused.
- **Credentials** are stored encrypted with their own key (`SMS_PARTNER_KEY`, bound to the partner id), never the vault
  key; only the gateway can read them and the console never shows them. SMPP passwords are at most 8 characters.

## Submit

1. Encode the text (GSM-7 or UCS-2), split into parts with our own concatenation header (UDH) so we control the part
   count we charged for.
2. Set source address type from the sender (alphanumeric, short code, or number). Registered delivery is asked on the
   first part only, and that part's report settles the whole message (one report a message, like the customer sees).
3. Store the partner's message id from `submit_sm_resp` against our part id. Some partners give ids in hex and report
   them in decimal (or the reverse). Each partner has one stated rule (`report_id_format`: same, dec_to_hex,
   hex_to_dec) and both ids are turned into one form by it; never guessed both ways, which could match another
   message. Ids must be 1 to 65 printable characters.
4. Each part takes its own place in the partner's speed limit. A later part the partner is briefly too busy for is
   tried again on the same bind; if it can't go, the message ends failed with our code 0x412 (partly sent).

## Delivery reports

- Partners send `deliver_sm` with a receipt (`id:… stat:DELIVRD err:…`) or the TLV fields
  (`receipted_message_id`, `message_state`). Both are read.
- ENROUTE and ACCEPTED are not answers and are skipped. A partner may push at most 4× its sending speed (at least 50
  a second); more is answered "throttled".
- A report can arrive **before** the submit response, **twice**, or **days late**. Reports are matched by partner +
  partner message id; an early report waits briefly for its submit response; duplicates are ignored.
- Partner states map to ours: delivered, undeliverable, expired, rejected, unknown, with the partner's error code kept
  for the console and a plain meaning for the customer.

## Inbound messages (replies, MO)

`deliver_sm` that is not a receipt is an inbound message. It is matched to a business by the number or short code it
was sent to, checked for opt-out words (STOP and the like), stored, and passed to the business (SMPP bind or webhook,
later the Inbox). Phase 1 stores them; the inbox and two-way flows come later (needs a short code or long numbers).

## Partner balance and health

Where a partner offers a balance check, the gateway reads it hourly and alerts when it runs low. Health (binds up,
window use, errors, throttling, report rate) is recorded per minute for the console.

## As built (step 5, 13 Dec 2026)

Built: binds, windows, speed limits, keep-alive, rebind with backoff, TLS with host-name checks, route order, two
failover rounds, permanent refusals not retried, no-answer as `unknown`, reports by text or TLV, hex/decimal ids,
early reports waited for (1 s, then 4 s), reports after a restart matched in the database (within 72 hours), our cost
stored per message, the review fixes S-042 to S-051. Not yet: inbound messages are only audited (not stored),
partner balance and per-minute health, the alert after 1 minute down, automatic demotion, and the transactional re-send.

## As built (step 8, partner health, 13 Dec 2026)

Every 30 seconds the gateway reports each partner's binds wanted and up (`messaging.gw_partner_status`), refused
partners included as 0 up, over its own database connection. The scheduled jobs (every 5 minutes) then raise a high
alert for the super admin when an active partner has had no bind up for over a minute, when an active partner isn't
reported at all, or when the gateway has stopped reporting for over 2 minutes (or never reported). One open alert per
cause, raised again only after a person closes it. Alerts come first, so a slow roll-up can't lose one. About once an
hour the last 3 hours of messages are rolled up per partner, network and UTC hour: sent, delivered, failed and the
average delay to a delivered report (`messaging.partner_health`). Review S-081 to S-086. Not yet: partner balance,
per-minute window and throttling figures, per-attempt figures (each message counts against the last partner that
carried it), which auto-demotion needs.

## As built (step 8, replies, 13 Dec 2026)

A `deliver_sm` that isn't a receipt is read (GSM, Latin-1 or UCS-2; a part header skipped; text or message_payload)
and stored before it is acknowledged (`messaging.gw_inbound`, own connection). Whose it is: a number one business
holds (`messaging.reply_numbers`, set by the super admin with the partners that carry it); on a shared number, the one
business that texted that phone from it within 72 hours, and nobody when two did. A reply from a partner that doesn't
carry the number is nobody's. The text is sealed for that business and kept 90 days, the row 2 years; nobody's
replies keep no text and go after 30 days, at most 10,000 a partner a day. A whole-reply STOP goes on the shared
opt-out list within one scheduled tick (recorded as the business it answered); START and HELP are marked. The
business reads its replies with `listReplies`. Review S-087 to S-093. Not yet: passing replies on to the business
over SMPP or webhooks, a STOP nobody could be matched to (no business
to record it as), and erasing a person's SMS data on a deletion request (S-090).

Automatic answers to HELP and STOP (migration 0109, IND-024): right after storing a whole-reply HELP or STOP that is
one business's, the gateway asks `messaging.gw_auto_reply` with the phone's country (from its calling code). An
answer is due only to a phone in the reply number's own country and never to a blocked one (S-362), only while the
business may text and sends from the site and the super admin has answers on (S-363), within the platform's daily
total (S-364), where the country has replies and
"answer STOP and HELP" on (`country_replies.stop_help`), to the kind of number the country carries, from a partner
that carries the number; once per stored reply (a resend finds the same row), once a day per phone, number and word,
at most 500 a day per business. It goes back on the same partner, from the number the phone texted, as one
transactional text in the business's own words (`messaging.auto_replies`, set by the owner or a marketing lead on
SMS → Inbox; no links, S-365) or the standard ones, after the gateway runs the spam, blocked and held words over it.
Not charged to the business; each send is in the gateway's audit log. One thread
and a backlog of 200 in the gateway (`AutoReplies.kt`): past that an answer is dropped and logged.

## Partners with only an HTTP API (migration 0107, 21 Dec 2026)

Owner, 21 Dec 2026: "We need to get SMS through third party who provide HTTP as their connection request ... when
we're buying SMS from them." Every HTTP SMS API names its fields differently, so the super admin describes each one
once as a profile (Console → SMS → Partners, "How we connect: HTTP API"): the path to post to (`{system_id}` fills in
the login), JSON or form body, where the key goes (bearer, Basic with the login, a named header or a named body field),
which field takes the number (digits or with +), sender, text, our reference and the report address, up to 20 fixed
fields (never secrets: names like key or password are refused, S-349), where the partner's message id comes back, and
how its reports read (list, id, status, error, and which of its status words mean delivered, failed and so on).

- **Sending.** One request per message; the partner splits long texts. A yes with a usable id is sent. 429 or a request
  that never left (address refused, no connection, TLS failed, a key that can't go in a header) tries the next partner,
  and five in a row rest the partner for 30 s. Anything that may have been taken (5xx, 3xx, a timeout, a body cut short)
  ends unknown and is never sent elsewhere (S-351). Other 4xx is a refusal (our code 1043). 401/403 rests the partner
  and alerts. TLS (1.2 or 1.3, host name checked) or a private line always, even outside production; port 443 allowed.
  The address is resolved and checked on every request and the socket pinned to it (`PartnerAddress`); no redirects;
  answers capped at 64 KB and 15 s.
- **Reports.** Each partner gets its own report address with a secret in it,
  `<SMSGW_PUBLIC_URL>/v1/partner-reports/<partner>/<HMAC of the id under SMS_PARTNER_KEY>`, shown only to the super admin
  (needs `SMS_GATEWAY_PUBLIC_URL` in the app). Checked before the body is read; wrong guesses lock the address out;
  8 at once; one rate token per report. Reports are matched by partner and id, exactly as SMPP reports.
- **Key changes.** A new host, port, login, path, auth mode or body type clears the stored key and pauses the partner
  (S-049, S-348). A partner never changes between SMPP and HTTP (database trigger).
- **Still open:** per-partner report secret that can be rotated (S-347), a second sealed secret for partners that need
  two (S-349), an allow-list for private-line HTTP partners (S-350; don't mark HTTP partners private until it exists).

## Testing partners

A fake partner (SMSC simulator) in the test suite can accept, throttle, refuse, go silent, report late, report twice,
or never report, so every path above has a test before a real partner is connected.
